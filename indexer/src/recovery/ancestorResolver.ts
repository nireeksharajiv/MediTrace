/**
 * MediTrace Phase 3C — Step 7: Common Ancestor Discovery & Canonical Replacement Scanner
 */

import type { IndexerConfig } from '../config/index.js';
import {
  COLLECTION_BLOCKCHAIN_EVENTS,
  type FirestoreService,
  type IndexerCheckpoint
} from '../firestore/index.js';
import {
  decodeAndVerifyRangeLogs,
  fetchAndVerifyBlock,
  fetchAndVerifyHeaderChain,
  fetchLogsWithAdaptiveSplit,
  normalizeRawRpcLog,
  resolveSafeHeadBlock,
  ZERO_HASH_32,
  type VerifiedBlockHeader
} from '../indexing/index.js';
import type { RpcClient } from '../rpc/index.js';
import {
  DeepReorgError,
  RecoveryChainInconsistencyError,
  RecoveryCorruptionError,
  type ReplacementPlan,
  type ReplacementPromotionCandidate
} from './types.js';

const DEFAULT_HEADER_CONCURRENCY = 16;

async function getStoredIndexedHash(
  firestoreService: FirestoreService,
  checkpoint: IndexerCheckpoint,
  chainId: number,
  contractAddress: string,
  blockNumber: number,
  hasIndexedHistory: boolean
): Promise<string> {
  const indexed = await firestoreService.getIndexedBlock(chainId, contractAddress, blockNumber);
  if (indexed) {
    return indexed.blockHash.toLowerCase();
  }

  if (blockNumber === checkpoint.lastIndexedBlock) {
    return checkpoint.lastIndexedBlockHash.toLowerCase();
  }

  // Fallback for legacy pre-Step-7 checkpoints that lack indexed_blocks history.
  const db = firestoreService.getFirestore();
  const snap = await db
    .collection(COLLECTION_BLOCKCHAIN_EVENTS)
    .where('chainId', '==', chainId)
    .where('contractAddress', '==', contractAddress)
    .where('blockNumber', '==', blockNumber)
    .where('canonical', '==', true)
    .limit(1)
    .get();

  if (!snap.empty && snap.docs[0]) {
    const data = snap.docs[0].data() as { blockHash?: unknown };
    if (typeof data.blockHash === 'string' && /^0x[0-9a-f]{64}$/i.test(data.blockHash)) {
      return data.blockHash.toLowerCase();
    }
  }

  if (hasIndexedHistory) {
    throw new DeepReorgError(
      `Retained indexed_blocks history has a gap at block ${blockNumber}; cannot safely determine common ancestor.`
    );
  }

  throw new DeepReorgError(
    `Missing indexed_blocks and canonical event history at block ${blockNumber}; cannot verify fork point safely.`
  );
}

/**
 * Pure read-only scan of canonical replacement blocks [scanFrom .. safeHead] starting from
 * verified common ancestor block `A`, also checking `A`'s hash still matches `commonAncestorHash`.
 */
export async function scanReplacementCandidates(params: {
  config: IndexerConfig;
  rpcClient: RpcClient;
  commonAncestorBlock: number;
  commonAncestorHash: string;
  coldStartPreRange: boolean;
  preservedColdStartBlock: number | null;
  headerConcurrency?: number;
}): Promise<{
  safeHeadBlock: number;
  headers: Map<number, VerifiedBlockHeader>;
  decodedEvents: ReplacementPlan['decodedEvents'];
  blockGroups: ReplacementPlan['blockGroups'];
  promotionCandidates: ReplacementPromotionCandidate[];
}> {
  const {
    config,
    rpcClient,
    commonAncestorBlock,
    commonAncestorHash,
    coldStartPreRange,
    preservedColdStartBlock,
    headerConcurrency = DEFAULT_HEADER_CONCURRENCY
  } = params;

  const chainId = config.chainId;
  const contractAddress = config.contractAddress.toLowerCase();

  const headInfo = await resolveSafeHeadBlock(rpcClient, config);
  if (!headInfo.hasSafeBlocks || headInfo.safeHead === null) {
    throw new RecoveryChainInconsistencyError(
      'Cannot scan canonical replacement range: safeHead block is not yet available.'
    );
  }
  const safeHead = headInfo.safeHead;

  const anchorBlock = await fetchAndVerifyBlock(rpcClient, commonAncestorBlock);
  if (commonAncestorBlock === 0 && anchorBlock.parentHash !== ZERO_HASH_32) {
    throw new RecoveryChainInconsistencyError('Genesis block 0 has non-zero parentHash.');
  }
  if (anchorBlock.hash !== commonAncestorHash.toLowerCase()) {
    throw new DeepReorgError(
      `Common ancestor block ${commonAncestorBlock} reorganized during recovery (${commonAncestorHash} vs ${anchorBlock.hash}).`
    );
  }

  const scanFrom =
    coldStartPreRange && preservedColdStartBlock === 0
      ? 0
      : commonAncestorBlock + 1;

  let headers = new Map<number, VerifiedBlockHeader>();
  let decodedEvents: ReplacementPlan['decodedEvents'] = [];
  let blockGroups: ReplacementPlan['blockGroups'] = [];
  const promotionCandidates: ReplacementPromotionCandidate[] = [];

  if (scanFrom <= safeHead) {
    const expectedPrevHash = scanFrom === 0 ? ZERO_HASH_32 : commonAncestorHash.toLowerCase();
    const headerChain = await fetchAndVerifyHeaderChain(
      rpcClient,
      scanFrom,
      safeHead,
      expectedPrevHash,
      headerConcurrency
    );
    headers = headerChain.headers;

    const rawLogs = await fetchLogsWithAdaptiveSplit(
      rpcClient,
      contractAddress,
      scanFrom,
      safeHead
    );

    const rawByKey = new Map<string, { topics: string[]; data: string }>();
    for (const raw of rawLogs) {
      const normalized = normalizeRawRpcLog(raw);
      rawByKey.set(`${normalized.transactionHash}:${normalized.logIndex}`, {
        topics: [...normalized.topics],
        data: normalized.data
      });
    }

    const decoded = decodeAndVerifyRangeLogs(rawLogs, headers, contractAddress, chainId);
    decodedEvents = decoded.decodedEvents;
    blockGroups = decoded.blockGroups;

    for (const ev of decodedEvents) {
      const hdr = headers.get(ev.blockNumber);
      const rawEntry = rawByKey.get(`${ev.transactionHash.toLowerCase()}:${ev.logIndex}`);
      if (!hdr || !rawEntry) {
        throw new RecoveryChainInconsistencyError(
          `Replacement event ${ev.eventId} missing verified header or raw log payload.`
        );
      }
      promotionCandidates.push({
        decoded: ev,
        rawTopics: rawEntry.topics,
        rawData: rawEntry.data,
        verifiedBlockHash: hdr.hash,
        blockTimestampSeconds: hdr.timestamp
      });
    }
  }

  return {
    safeHeadBlock: safeHead,
    headers,
    decodedEvents,
    blockGroups,
    promotionCandidates
  };
}

/**
 * Pure read-only Phase: finds the highest common canonical ancestor block `A`,
 * enforces retained history / startBlock boundaries (throwing DeepReorgError if exceeded),
 * validates contiguous canonical headers across `[A+1 .. safeHead]`, and decodes canonical
 * replacement logs so any Flip-Flop promotion candidates are validated before DB writes.
 */
export async function findCommonAncestorAndPlan(params: {
  config: IndexerConfig;
  rpcClient: RpcClient;
  firestoreService: FirestoreService;
  checkpoint: IndexerCheckpoint;
  startBlock: number;
  headerConcurrency?: number;
}): Promise<ReplacementPlan> {
  const {
    config,
    rpcClient,
    firestoreService,
    checkpoint,
    startBlock,
    headerConcurrency = DEFAULT_HEADER_CONCURRENCY
  } = params;

  const chainId = config.chainId;
  const contractAddress = config.contractAddress.toLowerCase();
  const normalizedStart =
    typeof startBlock === 'number' && Number.isSafeInteger(startBlock) && startBlock >= 0
      ? startBlock
      : 0;

  const headInfo = await resolveSafeHeadBlock(rpcClient, config);
  if (!headInfo.hasSafeBlocks || headInfo.safeHead === null) {
    throw new RecoveryChainInconsistencyError(
      'Cannot execute reorg recovery: safeHead block is not yet available.'
    );
  }
  const safeHead = headInfo.safeHead;

  const hasIndexedBlocks = checkpoint.hasIndexedBlocks ?? true;
  let commonAncestorBlock: number | null = null;
  let commonAncestorHash = '';
  let commonAncestorTimestamp = 0;
  let coldStartPreRange = false;
  let preservedColdStartBlock: number | null = null;

  if (!hasIndexedBlocks) {
    const coldStart = checkpoint.coldStartBlock ?? normalizedStart;
    if (!Number.isSafeInteger(coldStart) || coldStart < 0) {
      throw new RecoveryCorruptionError(
        'Cold-start checkpoint has hasIndexedBlocks=false without a valid coldStartBlock.'
      );
    }
    const anchorBlockNum = coldStart > 0 ? coldStart - 1 : 0;
    if (safeHead < coldStart) {
      throw new RecoveryChainInconsistencyError(
        `Safe head block ${safeHead} is behind coldStartBlock ${coldStart} during recovery.`
      );
    }

    const canonicalAnchor = await fetchAndVerifyBlock(rpcClient, anchorBlockNum);
    if (coldStart === 0 && canonicalAnchor.parentHash !== ZERO_HASH_32) {
      throw new RecoveryChainInconsistencyError('Genesis block 0 returned unexpected parentHash.');
    }
    if (canonicalAnchor.hash !== checkpoint.lastIndexedBlockHash.toLowerCase()) {
      throw new DeepReorgError(
        `Pre-start cold anchor block ${anchorBlockNum} hash mismatch (${checkpoint.lastIndexedBlockHash} vs ${canonicalAnchor.hash}); cannot recover automatically.`
      );
    }

    commonAncestorBlock = anchorBlockNum;
    commonAncestorHash = canonicalAnchor.hash;
    commonAncestorTimestamp = canonicalAnchor.timestamp;
    coldStartPreRange = true;
    preservedColdStartBlock = coldStart;
  } else {
    const earliestRecord = await firestoreService.getEarliestIndexedBlock(chainId, contractAddress);
    const minStartBoundary = normalizedStart > 0 ? normalizedStart - 1 : 0;
    const lowerBound = earliestRecord
      ? Math.max(earliestRecord.blockNumber, minStartBoundary)
      : minStartBoundary;

    const searchTop = Math.min(checkpoint.lastIndexedBlock, safeHead);
    if (searchTop < lowerBound) {
      throw new DeepReorgError(
        `Canonical safeHead ${safeHead} fell below retained lowerBound ${lowerBound}; exceeds safe reorg recovery window.`
      );
    }

    for (let b = searchTop; b >= lowerBound; b--) {
      const storedHash = await getStoredIndexedHash(
        firestoreService,
        checkpoint,
        chainId,
        contractAddress,
        b,
        earliestRecord !== null
      );
      const canonicalBlock = await fetchAndVerifyBlock(rpcClient, b);
      if (b === 0 && canonicalBlock.parentHash !== ZERO_HASH_32) {
        throw new RecoveryChainInconsistencyError('Genesis block 0 has non-zero parentHash.');
      }

      if (canonicalBlock.hash === storedHash) {
        commonAncestorBlock = b;
        commonAncestorHash = canonicalBlock.hash;
        commonAncestorTimestamp = canonicalBlock.timestamp;
        break;
      }
    }

    if (commonAncestorBlock === null) {
      throw new DeepReorgError(
        `No matching canonical block found between ${searchTop} and lower bound ${lowerBound}; reorganization exceeds retained history window.`
      );
    }

    if (commonAncestorBlock < normalizedStart) {
      // e.g. commonAncestorBlock === startBlock - 1 on warm checkpoint where startBlock reorged
      coldStartPreRange = true;
      preservedColdStartBlock = normalizedStart;
    }
  }

  const replacement = await scanReplacementCandidates({
    config,
    rpcClient,
    commonAncestorBlock,
    commonAncestorHash,
    coldStartPreRange,
    preservedColdStartBlock,
    headerConcurrency
  });

  return {
    commonAncestorBlock,
    commonAncestorHash,
    commonAncestorTimestamp,
    safeHeadBlock: replacement.safeHeadBlock,
    coldStartPreRange,
    preservedColdStartBlock,
    headers: replacement.headers,
    decodedEvents: replacement.decodedEvents,
    blockGroups: replacement.blockGroups,
    promotionCandidates: replacement.promotionCandidates
  };
}
