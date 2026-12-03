/**
 * MediTrace Phase 3C — Step 6: Cold-Start Anchor & Lease Lifecycle Manager
 */

import { Timestamp } from 'firebase-admin/firestore';
import {
  CheckpointVersionConflictError,
  computeCheckpointId,
  FirestoreError,
  isAlreadyExistsError,
  LeaseFencingError,
  type FirestoreService,
  type IndexerCheckpoint,
  type LeaseFencingToken
} from '../firestore/index.js';
import type { RpcClient } from '../rpc/index.js';
import { fetchAndVerifyBlock, ZERO_HASH_32 } from './rpcScanner.js';
import {
  ConcurrentIngestionError,
  IndexerHaltedError,
  LeaseLostError,
  MalformedCheckpointError,
  RecoveryRequiredError,
  ReorgDetectedError
} from './types.js';

export interface AcquiredLease {
  workerId: string;
  checkpoint: IndexerCheckpoint;
  leaseExpiresAtMs: number;
}

export function buildLeaseFencingToken(
  lease: AcquiredLease,
  safetyMarginMs: number,
  nowMs: () => number
): LeaseFencingToken {
  return {
    checkpointId: computeCheckpointId(lease.checkpoint.chainId, lease.checkpoint.contractAddress),
    expectedVersion: lease.checkpoint.version,
    leaseOwnerId: lease.workerId,
    safetyMarginMs,
    nowMs
  };
}

export function resolveNextFromBlock(cp: IndexerCheckpoint): {
  hasIndexedBlocks: boolean;
  fromBlock: number;
  expectedAnchorHash: string;
} {
  const hasIndexedBlocks = cp.hasIndexedBlocks ?? true;
  if (!hasIndexedBlocks) {
    if (typeof cp.coldStartBlock !== 'number' || !Number.isSafeInteger(cp.coldStartBlock) || cp.coldStartBlock < 0) {
      throw new MalformedCheckpointError(
        'Cold-start checkpoint has hasIndexedBlocks=false without a valid non-negative coldStartBlock.'
      );
    }
    return {
      hasIndexedBlocks: false,
      fromBlock: cp.coldStartBlock,
      expectedAnchorHash: cp.lastIndexedBlockHash.toLowerCase()
    };
  }
  return {
    hasIndexedBlocks: true,
    fromBlock: cp.lastIndexedBlock + 1,
    expectedAnchorHash: cp.lastIndexedBlockHash.toLowerCase()
  };
}

function getEffectiveLeaseExpiryMs(cp: IndexerCheckpoint, staleTimeoutMs: number): number {
  if (cp.leaseExpiresAt && typeof cp.leaseExpiresAt.toMillis === 'function') {
    return cp.leaseExpiresAt.toMillis();
  }
  return cp.updatedAt.toMillis() + staleTimeoutMs;
}

function makeLease(workerId: string, checkpoint: IndexerCheckpoint, leaseExpiresAtMs: number): AcquiredLease {
  return { workerId, checkpoint, leaseExpiresAtMs };
}

export async function acquireOrCreateLease(
  firestoreService: FirestoreService,
  rpcClient: RpcClient,
  params: {
    chainId: number;
    contractAddress: string;
    startBlock: number;
    safeHead: number;
    hasSafeBlocks: boolean;
    workerId: string;
    leaseDurationMs: number;
    staleTimeoutMs: number;
    nowMs: () => number;
    afterPreLeaseAnchorCheck?: () => Promise<void> | void;
  }
): Promise<
  | { action: 'LEASED'; lease: AcquiredLease }
  | { action: 'IDLE'; checkpoint: IndexerCheckpoint }
  | { action: 'NO_SAFE_BLOCKS'; checkpoint: IndexerCheckpoint | null }
> {
  const { chainId, contractAddress, startBlock, safeHead, hasSafeBlocks, workerId, leaseDurationMs, staleTimeoutMs, nowMs } = params;

  const cp = await firestoreService.getCheckpoint(chainId, contractAddress);

  // =========================================
  // 1. COLD START (NO CHECKPOINT EXISTS YET)
  // =========================================
  if (cp === null) {
    if (!hasSafeBlocks || safeHead < startBlock) {
      return { action: 'NO_SAFE_BLOCKS', checkpoint: null };
    }

    let anchorNum: number;
    let anchorHash: string;
    let anchorTimestamp: number;

    if (startBlock === 0) {
      const block0 = await fetchAndVerifyBlock(rpcClient, 0);
      if (block0.parentHash !== ZERO_HASH_32) {
        throw new ReorgDetectedError('Genesis block 0 has unexpected non-zero parentHash.');
      }
      anchorNum = 0;
      anchorHash = block0.hash;
      anchorTimestamp = block0.timestamp;
    } else {
      const preStart = await fetchAndVerifyBlock(rpcClient, startBlock - 1);
      const firstBlock = await fetchAndVerifyBlock(rpcClient, startBlock);
      if (firstBlock.parentHash !== preStart.hash) {
        throw new ReorgDetectedError(
          `Cold-start chain discontinuity between block ${startBlock - 1} and block ${startBlock}.`
        );
      }
      anchorNum = startBlock - 1;
      anchorHash = preStart.hash;
      anchorTimestamp = preStart.timestamp;
    }

    const expiresAtMs = nowMs() + leaseDurationMs;
    try {
      const created = await firestoreService.createCheckpoint({
        chainId,
        contractAddress: contractAddress.toLowerCase(),
        lastIndexedBlock: anchorNum,
        lastIndexedBlockHash: anchorHash,
        lastFinalizedBlock: safeHead,
        checkpointTimestamp: Timestamp.fromMillis(anchorTimestamp * 1000),
        status: 'INGESTING',
        activeRecoveryJobId: null,
        consecutiveRpcErrors: 0,
        hasIndexedBlocks: false,
        coldStartBlock: startBlock,
        leaseOwnerId: workerId,
        leaseExpiresAt: Timestamp.fromMillis(expiresAtMs)
      });
      return { action: 'LEASED', lease: makeLease(workerId, created, expiresAtMs) };
    } catch (err: unknown) {
      if (
        isAlreadyExistsError(err) ||
        (err instanceof FirestoreError && err.message.toLowerCase().includes('already exists'))
      ) {
        throw new ConcurrentIngestionError(
          'Concurrent cold-start checkpoint creation lost to another worker.',
          err
        );
      }
      throw err;
    }
  }

  // =========================================
  // 2. EXISTING CHECKPOINT: GUARD STATUS & LEASE
  // =========================================
  if (cp.status === 'RECOVERING') {
    throw new RecoveryRequiredError();
  }
  if (cp.status === 'HALTED') {
    throw new IndexerHaltedError();
  }

  const currentNow = nowMs();
  if (cp.status === 'INGESTING') {
    const existingExpiryMs = getEffectiveLeaseExpiryMs(cp, staleTimeoutMs);
    if (currentNow < existingExpiryMs) {
      throw new ConcurrentIngestionError(
        `Checkpoint is actively leased by worker "${cp.leaseOwnerId ?? 'unknown'}" until ${existingExpiryMs}.`
      );
    }
  }

  // Validate checkpoint progress fields & verify anchor block on-chain
  const { hasIndexedBlocks, fromBlock } = resolveNextFromBlock(cp);
  const currentAnchor = await fetchAndVerifyBlock(rpcClient, cp.lastIndexedBlock);
  if (currentAnchor.hash !== cp.lastIndexedBlockHash.toLowerCase()) {
    try {
      await firestoreService.updateCheckpoint(
        {
          ...cp,
          status: 'RECOVERING',
          leaseOwnerId: null,
          leaseExpiresAt: null
        },
        cp.version
      );
    } catch (updateErr: unknown) {
      if (updateErr instanceof CheckpointVersionConflictError) {
        throw new ConcurrentIngestionError('Checkpoint modified concurrently while flagging reorg.', updateErr);
      }
      throw updateErr;
    }
    throw new ReorgDetectedError(
      `Checkpoint anchor mismatch at block ${cp.lastIndexedBlock}: stored ${cp.lastIndexedBlockHash}, chain ${currentAnchor.hash}.`
    );
  }

  if (params.afterPreLeaseAnchorCheck) {
    await params.afterPreLeaseAnchorCheck();
  }

  // Handle caught-up idle state cleanly without unnecessary writes (or finalize expired idle lease)
  if (!hasSafeBlocks || (hasIndexedBlocks && safeHead < fromBlock)) {
    if (cp.status === 'INGESTING') {
      try {
        const released = await firestoreService.updateCheckpoint(
          {
            ...cp,
            lastFinalizedBlock: hasSafeBlocks ? Math.max(cp.lastFinalizedBlock, safeHead) : cp.lastFinalizedBlock,
            status: 'SYNCED',
            hasIndexedBlocks: true,
            coldStartBlock: null,
            leaseOwnerId: null,
            leaseExpiresAt: null
          },
          cp.version
        );
        return { action: 'IDLE', checkpoint: released };
      } catch (err: unknown) {
        if (err instanceof CheckpointVersionConflictError) {
          throw new ConcurrentIngestionError('Checkpoint modified concurrently while clearing expired idle lease.', err);
        }
        throw err;
      }
    }
    return hasSafeBlocks
      ? { action: 'IDLE', checkpoint: cp }
      : { action: 'NO_SAFE_BLOCKS', checkpoint: cp };
  }

  // Claim exclusive lease via OCC transaction
  const claimExpiresAtMs = nowMs() + leaseDurationMs;
  try {
    const claimed = await firestoreService.updateCheckpoint(
      {
        ...cp,
        hasIndexedBlocks,
        coldStartBlock: hasIndexedBlocks ? null : cp.coldStartBlock,
        status: 'INGESTING',
        leaseOwnerId: workerId,
        leaseExpiresAt: Timestamp.fromMillis(claimExpiresAtMs)
      },
      cp.version
    );
    return { action: 'LEASED', lease: makeLease(workerId, claimed, claimExpiresAtMs) };
  } catch (err: unknown) {
    if (err instanceof CheckpointVersionConflictError) {
      throw new ConcurrentIngestionError('Checkpoint version conflict while acquiring lease.', err);
    }
    throw err;
  }
}

export async function ensureLeaseValidOrRenew(
  firestoreService: FirestoreService,
  lease: AcquiredLease,
  params: {
    leaseDurationMs: number;
    renewLeadMs: number;
    safetyMarginMs: number;
    nowMs: () => number;
  }
): Promise<AcquiredLease> {
  const { leaseDurationMs, renewLeadMs, safetyMarginMs, nowMs } = params;
  const remainingMs = lease.leaseExpiresAtMs - nowMs();

  if (remainingMs <= safetyMarginMs) {
    throw new LeaseLostError(
      `Ingestion lease is expired or within commit safety margin (${remainingMs}ms remaining).`
    );
  }

  if (remainingMs > renewLeadMs) {
    return lease;
  }

  const nextExpiryMs = nowMs() + leaseDurationMs;
  const fencing = buildLeaseFencingToken(lease, safetyMarginMs, nowMs);
  try {
    const renewed = await firestoreService.updateCheckpoint(
      {
        ...lease.checkpoint,
        status: 'INGESTING',
        leaseOwnerId: lease.workerId,
        leaseExpiresAt: Timestamp.fromMillis(nextExpiryMs)
      },
      lease.checkpoint.version,
      { leaseFencing: fencing }
    );
    return makeLease(lease.workerId, renewed, nextExpiryMs);
  } catch (err: unknown) {
    if (err instanceof CheckpointVersionConflictError || err instanceof LeaseFencingError) {
      throw new LeaseLostError('Lease renewal rejected due to expiry or concurrent takeover.', err);
    }
    throw err;
  }
}

export async function commitRangeProgress(
  firestoreService: FirestoreService,
  lease: AcquiredLease,
  params: {
    lastIndexedBlock: number;
    lastIndexedBlockHash: string;
    lastFinalizedBlock: number;
    checkpointTimestampSec: number;
    nextStatus: 'INGESTING' | 'SYNCED';
    leaseDurationMs: number;
    safetyMarginMs: number;
    nowMs: () => number;
  }
): Promise<AcquiredLease> {
  const {
    lastIndexedBlock,
    lastIndexedBlockHash,
    lastFinalizedBlock,
    checkpointTimestampSec,
    nextStatus,
    leaseDurationMs,
    safetyMarginMs,
    nowMs
  } = params;

  const fencing = buildLeaseFencingToken(lease, safetyMarginMs, nowMs);
  const nextExpiryMs = nowMs() + leaseDurationMs;

  try {
    const updated = await firestoreService.updateCheckpoint(
      {
        ...lease.checkpoint,
        lastIndexedBlock,
        lastIndexedBlockHash: lastIndexedBlockHash.toLowerCase(),
        lastFinalizedBlock: Math.max(lease.checkpoint.lastFinalizedBlock, lastFinalizedBlock),
        checkpointTimestamp: Timestamp.fromMillis(checkpointTimestampSec * 1000),
        hasIndexedBlocks: true,
        coldStartBlock: null,
        status: nextStatus,
        consecutiveRpcErrors: 0,
        leaseOwnerId: nextStatus === 'INGESTING' ? lease.workerId : null,
        leaseExpiresAt: nextStatus === 'INGESTING' ? Timestamp.fromMillis(nextExpiryMs) : null
      },
      lease.checkpoint.version,
      { leaseFencing: fencing }
    );
    return makeLease(lease.workerId, updated, nextStatus === 'INGESTING' ? nextExpiryMs : 0);
  } catch (err: unknown) {
    if (err instanceof CheckpointVersionConflictError || err instanceof LeaseFencingError) {
      throw new LeaseLostError('Checkpoint range commit fenced due to expiry or takeover.', err);
    }
    throw err;
  }
}

export async function releaseLeaseOnFailure(
  firestoreService: FirestoreService,
  lease: AcquiredLease | null,
  outcome: {
    targetStatus: 'SYNCED' | 'RECOVERING' | 'HALTED';
    incrementRpcErrors: boolean;
  }
): Promise<void> {
  if (!lease) return;

  try {
    await firestoreService.updateCheckpoint(
      {
        ...lease.checkpoint,
        status: outcome.targetStatus,
        consecutiveRpcErrors: outcome.incrementRpcErrors
          ? lease.checkpoint.consecutiveRpcErrors + 1
          : lease.checkpoint.consecutiveRpcErrors,
        leaseOwnerId: null,
        leaseExpiresAt: null
      },
      lease.checkpoint.version
    );
  } catch (err: unknown) {
    // If another worker already superseded our heldVersion, NEVER overwrite its checkpoint
    if (err instanceof CheckpointVersionConflictError) {
      return;
    }
    // Best-effort cleanup; preserve original failure cause for caller
  }
}
