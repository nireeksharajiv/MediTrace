/**
 * MediTrace Phase 3C — Step 6: Block Scanning & Ingestion Orchestrator
 */

import { randomUUID } from 'node:crypto';
import { ethers } from 'ethers';
import {
  CheckpointVersionConflictError,
  FirestoreAuthError,
  isTransientFirestoreError,
  LeaseFencingError
} from '../firestore/index.js';
import { StaleLeaseFencingError } from '../materialization/index.js';
import {
  ChainIdMismatchError,
  ContractInterfaceMismatchError,
  ContractNotFoundError,
  RpcAuthError,
  RpcNetworkError,
  RpcRateLimitError,
  RpcTimeoutError
} from '../rpc/index.js';
import { logError, logInfo, logWarn, sleep } from '../utils/index.js';
import {
  acquireOrCreateLease,
  buildLeaseFencingToken,
  commitRangeProgress,
  ensureLeaseValidOrRenew,
  releaseLeaseOnFailure,
  resolveNextFromBlock,
  type AcquiredLease
} from './checkpointLease.js';
import {
  decodeAndVerifyRangeLogs,
  fetchAndVerifyBlock,
  fetchAndVerifyHeaderChain,
  fetchLogsWithAdaptiveSplit,
  resolveSafeHeadBlock
} from './rpcScanner.js';
import {
  ConcurrentIngestionError,
  IngestionError,
  LeaseLostError,
  ReorgDetectedError,
  type EventIndexerOrchestrator,
  type IngestionOrchestratorDeps,
  type ScanRangeResult,
  type SyncCycleResult
} from './types.js';

function isTransientRpcError(err: unknown): boolean {
  return (
    err instanceof RpcRateLimitError ||
    err instanceof RpcTimeoutError ||
    err instanceof RpcNetworkError
  );
}

function isFencingOrConcurrencyError(err: unknown): boolean {
  return (
    err instanceof ConcurrentIngestionError ||
    err instanceof LeaseLostError ||
    err instanceof LeaseFencingError ||
    err instanceof StaleLeaseFencingError ||
    err instanceof CheckpointVersionConflictError
  );
}

function isFatalStartupOrAuthError(err: unknown): boolean {
  return (
    err instanceof RpcAuthError ||
    err instanceof ChainIdMismatchError ||
    err instanceof ContractNotFoundError ||
    err instanceof ContractInterfaceMismatchError ||
    err instanceof FirestoreAuthError
  );
}

export function createIngestionOrchestrator(
  deps: IngestionOrchestratorDeps
): EventIndexerOrchestrator {
  const { config, rpcClient, firestoreService, materializationEngine } = deps;

  if (!config || typeof config !== 'object') {
    throw new IngestionError('IndexerConfig is required for ingestion orchestrator.');
  }
  if (!Number.isSafeInteger(config.chainId) || config.chainId <= 0) {
    throw new IngestionError(`Invalid config.chainId: ${String(config.chainId)}.`);
  }
  if (!config.contractAddress || !ethers.isAddress(config.contractAddress)) {
    throw new IngestionError(`Invalid config.contractAddress: "${String(config.contractAddress)}".`);
  }
  if (!Number.isSafeInteger(config.blockChunkSize) || config.blockChunkSize <= 0) {
    throw new IngestionError(`Invalid config.blockChunkSize: ${String(config.blockChunkSize)}.`);
  }

  const startBlock = deps.startBlock ?? 0;
  if (!Number.isSafeInteger(startBlock) || startBlock < 0) {
    throw new IngestionError(`Invalid startBlock: ${String(startBlock)}. Must be non-negative safe integer.`);
  }

  const leaseDurationMs = deps.leaseDurationMs ?? (Number.isSafeInteger(config.staleTimeoutMs) && config.staleTimeoutMs > 0 ? config.staleTimeoutMs : 60_000);
  const safetyMarginMs = deps.safetyMarginMs ?? Math.min(10_000, Math.floor(leaseDurationMs / 4));
  const renewLeadMs = deps.renewLeadMs ?? Math.floor(leaseDurationMs / 2);

  if (
    !Number.isFinite(leaseDurationMs) ||
    leaseDurationMs <= 0 ||
    !Number.isFinite(safetyMarginMs) ||
    safetyMarginMs < 0 ||
    !Number.isFinite(renewLeadMs) ||
    renewLeadMs <= safetyMarginMs ||
    renewLeadMs >= leaseDurationMs
  ) {
    throw new IngestionError(
      'Invalid lease timing configuration: must satisfy 0 <= safetyMarginMs < renewLeadMs < leaseDurationMs.'
    );
  }

  const normalizedContract = config.contractAddress.toLowerCase();
  const workerId = deps.workerId || `worker-${randomUUID()}`;
  const nowMs = deps.nowMs ?? Date.now;
  const sleepFn = deps.sleepFn ?? sleep;
  const headerConcurrency = deps.headerFetchConcurrency ?? 16;

  let isRunning = false;
  let stopRequested = false;
  let lastProcessedBlock = 0;
  let activeLoopPromise: Promise<void> | null = null;
  let cancelSleep: (() => void) | null = null;

  const waitPollInterval = async (ms: number): Promise<void> => {
    if (stopRequested) return;
    await Promise.race([
      sleepFn(ms),
      new Promise<void>((resolve) => {
        cancelSleep = resolve;
      })
    ]);
    cancelSleep = null;
  };

  const orchestrator: EventIndexerOrchestrator = {
    get isRunning() {
      return isRunning;
    },
    get lastProcessedBlock() {
      return lastProcessedBlock;
    },

    async validateStartup(): Promise<void> {
      if (!firestoreService.isInitialized()) {
        throw new FirestoreAuthError(
          'FirestoreService is not initialized. Verify Firebase configuration before starting ingestion.'
        );
      }
      await rpcClient.validateConnection(config.chainId, normalizedContract);
      await resolveSafeHeadBlock(rpcClient, config);
    },

    async runCycle(): Promise<SyncCycleResult> {
      if (!firestoreService.isInitialized()) {
        throw new FirestoreAuthError(
          'FirestoreService is not initialized. Cannot execute ingestion cycle.'
        );
      }

      const headInfo = await resolveSafeHeadBlock(rpcClient, config);
      const leaseAttempt = await acquireOrCreateLease(firestoreService, rpcClient, {
        chainId: config.chainId,
        contractAddress: normalizedContract,
        startBlock,
        safeHead: headInfo.safeHead,
        hasSafeBlocks: headInfo.hasSafeBlocks,
        workerId,
        leaseDurationMs,
        staleTimeoutMs: leaseDurationMs,
        nowMs,
        afterPreLeaseAnchorCheck: deps.hooks?.afterPreLeaseAnchorCheck
      });

      if (leaseAttempt.action === 'IDLE' || leaseAttempt.action === 'NO_SAFE_BLOCKS') {
        if (leaseAttempt.checkpoint) {
          lastProcessedBlock = leaseAttempt.checkpoint.lastIndexedBlock;
        }
        return {
          status: leaseAttempt.action,
          safeHeadBlock: headInfo.safeHead,
          previousIndexedBlock: leaseAttempt.checkpoint?.lastIndexedBlock ?? null,
          newIndexedBlock: leaseAttempt.checkpoint?.lastIndexedBlock ?? null,
          rangesProcessed: [],
          checkpoint: leaseAttempt.checkpoint
        };
      }

      let lease: AcquiredLease = leaseAttempt.lease;
      const previousIndexedBlock =
        (lease.checkpoint.hasIndexedBlocks ?? true) ? lease.checkpoint.lastIndexedBlock : null;
      const rangesProcessed: ScanRangeResult[] = [];

      try {
        const nextPlan = resolveNextFromBlock(lease.checkpoint);
        let nextFrom = nextPlan.fromBlock;
        let currentAnchorHash = nextPlan.expectedAnchorHash;
        let currentAnchorBlockNum = lease.checkpoint.lastIndexedBlock;

        if (!headInfo.hasSafeBlocks || nextFrom > headInfo.safeHead) {
          // Cold-start lease or edge where safeHead stepped below coldStartBlock
          const fencing = buildLeaseFencingToken(lease, safetyMarginMs, nowMs);
          await firestoreService.updateCheckpoint(
            {
              ...lease.checkpoint,
              status: 'SYNCED',
              leaseOwnerId: null,
              leaseExpiresAt: null
            },
            lease.checkpoint.version,
            { leaseFencing: fencing }
          );
          return {
            status: 'NO_SAFE_BLOCKS',
            safeHeadBlock: headInfo.safeHead,
            previousIndexedBlock,
            newIndexedBlock: lease.checkpoint.lastIndexedBlock,
            rangesProcessed: [],
            checkpoint: lease.checkpoint
          };
        }

        const leaseParams = { leaseDurationMs, renewLeadMs, safetyMarginMs, nowMs };

        while (nextFrom <= headInfo.safeHead) {
          const chunkFrom = nextFrom;
          const chunkTo = Math.min(chunkFrom + config.blockChunkSize - 1, headInfo.safeHead);

          lease = await ensureLeaseValidOrRenew(firestoreService, lease, leaseParams);

          if (deps.hooks?.beforeChunkScan) {
            await deps.hooks.beforeChunkScan(chunkFrom, chunkTo);
          }

          // 1. Validate contiguous canonical header chain across entire chunk [chunkFrom .. chunkTo]
          const { headers, endBlock } = await fetchAndVerifyHeaderChain(
            rpcClient,
            chunkFrom,
            chunkTo,
            currentAnchorHash,
            headerConcurrency
          );

          // 2. Fetch raw logs (with adaptive range-limit splitting) & verify/decode/sort
          const rawLogs = await fetchLogsWithAdaptiveSplit(
            rpcClient,
            normalizedContract,
            chunkFrom,
            chunkTo
          );
          const { blockGroups, decodedEvents, ignoredUnsupportedCount } = decodeAndVerifyRangeLogs(
            rawLogs,
            headers,
            normalizedContract,
            config.chainId
          );

          if (deps.hooks?.afterChunkValidationBeforeWrites) {
            await deps.hooks.afterChunkValidationBeforeWrites(chunkFrom, chunkTo);
          }

          // 3. Persist canonical events per block and materialize sequentially under atomic fencing
          let materializedCount = 0;
          let alreadyMaterializedCount = 0;

          for (const group of blockGroups) {
            lease = await ensureLeaseValidOrRenew(firestoreService, lease, leaseParams);
            if (deps.hooks?.beforeSaveEvents) {
              await deps.hooks.beforeSaveEvents(group.blockNumber, group.events);
            }

            await firestoreService.saveEvents(group.events, group.timestamp, {
              leaseFencing: buildLeaseFencingToken(lease, safetyMarginMs, nowMs)
            });

            for (const event of group.events) {
              lease = await ensureLeaseValidOrRenew(firestoreService, lease, leaseParams);
              if (deps.hooks?.beforeMaterializeEvent) {
                await deps.hooks.beforeMaterializeEvent(event);
              }

              const matResult = await materializationEngine.materializeEvent(event, group.timestamp, {
                leaseFencing: buildLeaseFencingToken(lease, safetyMarginMs, nowMs)
              });
              if (matResult.status === 'MATERIALIZED') {
                materializedCount++;
              } else {
                alreadyMaterializedCount++;
              }
              // Derived read models (idempotent). They run for already
              // materialized events too, so a crash between materialization
              // and projection is repaired when the chunk is retried.
              if (deps.projectReadModel) {
                await deps.projectReadModel(event);
              }
            }
          }

          // 4. Pre-commit tip & anchor re-check before advancing checkpoint
          const postAnchor = await fetchAndVerifyBlock(rpcClient, currentAnchorBlockNum);
          if (postAnchor.hash !== currentAnchorHash) {
            throw new ReorgDetectedError(
              `Pre-commit anchor mismatch at block ${currentAnchorBlockNum}: chain reorganized during chunk ingestion.`
            );
          }
          const postEnd = await fetchAndVerifyBlock(rpcClient, chunkTo);
          if (postEnd.hash !== endBlock.hash) {
            throw new ReorgDetectedError(
              `Pre-commit tip mismatch at block ${chunkTo}: chain reorganized during chunk ingestion.`
            );
          }

          lease = await ensureLeaseValidOrRenew(firestoreService, lease, leaseParams);
          if (headers.size > 0) {
            const blocksToSave = Array.from(headers.values());
            if (!(lease.checkpoint.hasIndexedBlocks ?? true) && !headers.has(postAnchor.number)) {
              blocksToSave.unshift(postAnchor);
            }
            await firestoreService.saveIndexedBlocks(
              config.chainId,
              normalizedContract,
              blocksToSave,
              {
                leaseFencing: buildLeaseFencingToken(lease, safetyMarginMs, nowMs)
              }
            );
          }

          lease = await ensureLeaseValidOrRenew(firestoreService, lease, leaseParams);
          if (deps.hooks?.beforeCommitRangeProgress) {
            await deps.hooks.beforeCommitRangeProgress(chunkFrom, chunkTo);
          }

          const isFinalChunk = chunkTo === headInfo.safeHead;
          lease = await commitRangeProgress(firestoreService, lease, {
            lastIndexedBlock: chunkTo,
            lastIndexedBlockHash: endBlock.hash,
            lastFinalizedBlock: headInfo.safeHead,
            checkpointTimestampSec: endBlock.timestamp,
            nextStatus: isFinalChunk ? 'SYNCED' : 'INGESTING',
            leaseDurationMs,
            safetyMarginMs,
            nowMs
          });

          const reorgHistoryWindow =
            config.reorgHistoryWindow ?? Math.max(config.maxLagBlocks * 4, 256);
          const minBlockToKeep = Math.min(headInfo.safeHead, chunkTo) - reorgHistoryWindow;
          if (minBlockToKeep > 0) {
            await firestoreService.pruneIndexedBlocksBelow(
              config.chainId,
              normalizedContract,
              minBlockToKeep
            );
          }

          rangesProcessed.push({
            fromBlock: chunkFrom,
            toBlock: chunkTo,
            fetchedLogCount: rawLogs.length,
            decodedEventCount: decodedEvents.length,
            ignoredUnsupportedCount,
            materializedCount,
            alreadyMaterializedCount,
            lastBlockHash: endBlock.hash
          });

          lastProcessedBlock = chunkTo;
          currentAnchorBlockNum = chunkTo;
          currentAnchorHash = endBlock.hash;
          nextFrom = chunkTo + 1;
        }

        return {
          status: 'SYNCED',
          safeHeadBlock: headInfo.safeHead,
          previousIndexedBlock,
          newIndexedBlock: lease.checkpoint.lastIndexedBlock,
          rangesProcessed,
          checkpoint: lease.checkpoint
        };
      } catch (err: unknown) {
        if (isFencingOrConcurrencyError(err) || err instanceof FirestoreAuthError) {
          throw err;
        }
        if (err instanceof ReorgDetectedError) {
          await releaseLeaseOnFailure(firestoreService, lease, {
            targetStatus: 'RECOVERING',
            incrementRpcErrors: false
          });
          throw err;
        }
        if (isTransientRpcError(err)) {
          await releaseLeaseOnFailure(firestoreService, lease, {
            targetStatus: 'SYNCED',
            incrementRpcErrors: true
          });
          throw err;
        }
        if (isTransientFirestoreError(err)) {
          // Nothing partial to undo: the checkpoint has not advanced past
          // this chunk and every write in it is idempotent. Retry later
          // instead of halting the indexer.
          await releaseLeaseOnFailure(firestoreService, lease, {
            targetStatus: 'SYNCED',
            incrementRpcErrors: false
          });
          throw err;
        }

        await releaseLeaseOnFailure(firestoreService, lease, {
          targetStatus: 'HALTED',
          incrementRpcErrors: false
        });
        throw err;
      }
    },

    async start(): Promise<void> {
      if (isRunning) return;
      stopRequested = false;
      isRunning = true;

      activeLoopPromise = (async () => {
        try {
          await orchestrator.validateStartup();
          while (!stopRequested) {
            try {
              const res = await orchestrator.runCycle();
              if (res.status === 'SYNCED' && res.rangesProcessed.length > 0) {
                logInfo('Ingestion cycle completed', {
                  safeHeadBlock: res.safeHeadBlock,
                  newIndexedBlock: res.newIndexedBlock,
                  chunks: res.rangesProcessed.length
                });
              }
            } catch (err: unknown) {
              if (isFatalStartupOrAuthError(err) || err instanceof ReorgDetectedError) {
                logError('Ingestion loop halting due to unrecoverable error', err);
                throw err;
              }
              if (err instanceof ConcurrentIngestionError || err instanceof LeaseLostError || err instanceof LeaseFencingError || err instanceof StaleLeaseFencingError) {
                logWarn('Ingestion cycle yielded due to lease ownership contention', {
                  reason: err instanceof Error ? err.message : String(err)
                });
              } else if (isTransientRpcError(err)) {
                logWarn('Transient RPC error during ingestion cycle; will retry after poll interval', {
                  reason: err instanceof Error ? err.message : String(err)
                });
              } else if (isTransientFirestoreError(err)) {
                logWarn('Transient Firestore error during ingestion cycle; will retry after poll interval', {
                  reason: err instanceof Error ? err.message : String(err)
                });
              } else {
                logError('Fatal processing failure during ingestion cycle; halting', err);
                throw err;
              }
            }

            if (!stopRequested) {
              await waitPollInterval(config.pollIntervalMs);
            }
          }
        } finally {
          isRunning = false;
        }
      })();

      await activeLoopPromise;
    },

    async stop(): Promise<void> {
      stopRequested = true;
      if (cancelSleep) {
        cancelSleep();
        cancelSleep = null;
      }
      if (activeLoopPromise) {
        try {
          await activeLoopPromise;
        } catch {
          // Surface errors to start() caller; stop() resolves cleanly
        }
      }
      isRunning = false;
    }
  };

  return orchestrator;
}
