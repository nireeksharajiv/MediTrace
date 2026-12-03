/**
 * MediTrace Firestore Database Integration & Canonical Event Store Module
 */

import fs from 'node:fs';
import admin from 'firebase-admin';
import { Timestamp } from 'firebase-admin/firestore';
import { ethers } from 'ethers';
import type { IndexerConfig } from '../config/index.js';
import { loadConfig } from '../config/index.js';
import { computeEventId, decodeEventLog, type DecodedEvent } from '../events/index.js';
import { sanitizeErrorMessage } from '../rpc/index.js';
import {
  FirestoreError,
  FirestoreAuthError,
  ConflictingEventError,
  PartialBatchWriteError,
  CheckpointVersionConflictError,
  CheckpointNotFoundError,
  InvalidTimestampError,
  InvalidMetadataError,
  LeaseFencingError,
  type FirestoreBlockchainEvent,
  type IndexerCheckpoint,
  type BatchWriteResult,
  type LeaseFencingToken,
  type SaveEventsOptions,
  type UpdateCheckpointOptions,
  type IndexedBlockInput,
  type IndexedBlockRecord,
  type RecoveryFencingToken,
  type RecoveryPromoteCandidate,
  type FirestoreService
} from './types.js';

export * from './types.js';

// =========================================
// CONSTANTS
// =========================================

/**
 * Maximum safe write operations per batch commit (enforcing conservative threshold <= 250)
 */
export const MAX_BATCH_SIZE = 250;

/**
 * Maximum safe indexed_blocks header writes or deletes per bounded transaction
 */
export const MAX_INDEXED_BLOCKS_PER_TX = 200;

/**
 * Maximum retry attempts for bounded concurrent collision reconciliation
 */
export const MAX_RECONCILIATION_ATTEMPTS = 5;

/**
 * Maximum safe Unix timestamp in seconds (9999-12-31T23:59:59Z)
 */
export const MAX_SAFE_EPOCH_SECONDS = 253402300799;

export const COLLECTION_BLOCKCHAIN_EVENTS = 'blockchain_events';
export const COLLECTION_INDEXER_CHECKPOINTS = 'indexer_checkpoints';
export const COLLECTION_INDEXED_BLOCKS = 'indexed_blocks';
export const COLLECTION_RECOVERY_JOBS = 'recovery_jobs';
export const SUBCOLLECTION_WORK_ITEMS = 'work_items';
export const SUBCOLLECTION_ENTITY_STAGES = 'entity_stages';

// =========================================
// VALIDATION & NORMALIZATION HELPERS
// =========================================

/**
 * Validates epoch seconds and safely converts to a Firestore Timestamp.
 * Rejects negative, unsafe, floating point, or out-of-range timestamps.
 */
export function validateAndConvertTimestamp(
  epochSeconds: number | bigint | string
): Timestamp {
  let sec: number;

  if (typeof epochSeconds === 'bigint') {
    if (epochSeconds < 0n || epochSeconds > BigInt(MAX_SAFE_EPOCH_SECONDS)) {
      throw new InvalidTimestampError(
        `Timestamp epoch seconds out of safe range: ${epochSeconds}. Must be between 0 and ${MAX_SAFE_EPOCH_SECONDS}.`
      );
    }
    sec = Number(epochSeconds);
  } else if (typeof epochSeconds === 'number') {
    if (!Number.isFinite(epochSeconds) || !Number.isSafeInteger(epochSeconds)) {
      throw new InvalidTimestampError(
        `Timestamp must be a safe integer number: ${epochSeconds}.`
      );
    }
    if (epochSeconds < 0 || epochSeconds > MAX_SAFE_EPOCH_SECONDS) {
      throw new InvalidTimestampError(
        `Timestamp epoch seconds out of safe range: ${epochSeconds}. Must be between 0 and ${MAX_SAFE_EPOCH_SECONDS}.`
      );
    }
    sec = epochSeconds;
  } else if (typeof epochSeconds === 'string') {
    const trimmed = epochSeconds.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new InvalidTimestampError(
        `Timestamp string must contain only digits: "${epochSeconds}".`
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_SAFE_EPOCH_SECONDS) {
      throw new InvalidTimestampError(
        `Timestamp epoch seconds out of safe range: "${epochSeconds}". Must be between 0 and ${MAX_SAFE_EPOCH_SECONDS}.`
      );
    }
    sec = parsed;
  } else {
    throw new InvalidTimestampError(
      `Invalid timestamp type: expected number, bigint, or digit string.`
    );
  }

  return Timestamp.fromMillis(sec * 1000);
}

/**
 * Computes canonical checkpoint document ID: {chainId}_{contractAddress}
 */
export function computeCheckpointId(chainId: number, contractAddress: string): string {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new InvalidMetadataError(`Invalid chainId for checkpoint: ${chainId}. Must be a positive safe integer.`);
  }
  if (!contractAddress || !ethers.isAddress(contractAddress)) {
    throw new InvalidMetadataError(`Invalid contractAddress for checkpoint: "${contractAddress}". Must be a valid 20-byte address.`);
  }
  return `${chainId}_${contractAddress.toLowerCase()}`;
}

/**
 * Maps a typed DecodedEvent to the FirestoreBlockchainEvent document schema.
 */
export function mapDecodedEventToFirestoreEvent(
  decoded: DecodedEvent,
  blockTimestamp: Timestamp,
  indexedAt: Timestamp
): FirestoreBlockchainEvent {
  // Validate metadata integrity
  if (!decoded.eventId || typeof decoded.eventId !== 'string') {
    throw new InvalidMetadataError('Decoded event is missing eventId.');
  }

  // Re-verify deterministic event ID match
  const expectedEventId = computeEventId(
    decoded.chainId,
    decoded.contractAddress,
    decoded.blockHash,
    decoded.transactionHash,
    decoded.logIndex
  );

  if (decoded.eventId !== expectedEventId) {
    throw new InvalidMetadataError(
      `Event ID mismatch: eventId "${decoded.eventId}" does not match canonical expected "${expectedEventId}".`
    );
  }

  return {
    eventId: decoded.eventId,
    chainId: decoded.chainId,
    contractAddress: decoded.contractAddress.toLowerCase(),
    eventName: decoded.eventName,
    blockNumber: decoded.blockNumber,
    blockHash: decoded.blockHash.toLowerCase(),
    transactionHash: decoded.transactionHash.toLowerCase(),
    transactionIndex: decoded.transactionIndex,
    logIndex: decoded.logIndex,
    timestamp: blockTimestamp,
    indexedAt,
    args: decoded.args as unknown as Record<string, unknown>,
    indexedParams: decoded.indexedParams,
    nonIndexedParams: decoded.nonIndexedParams,
    entityKeys: decoded.entityKeys,
    canonical: true
  };
}

// =========================================
// CANONICAL EQUALITY & CONCURRENCY HELPERS
// =========================================

export function isHexString(val: unknown): val is string {
  return typeof val === 'string' && /^0x[0-9a-fA-F]*$/i.test(val);
}

export function getTimestampSecondsAndNanos(
  ts: unknown
): { seconds: number; nanoseconds: number } | null {
  if (!ts || typeof ts !== 'object') return null;
  const obj = ts as {
    seconds?: unknown;
    nanoseconds?: unknown;
    _seconds?: unknown;
    _nanoseconds?: unknown;
  };
  const sec =
    obj.seconds !== undefined
      ? Number(obj.seconds)
      : obj._seconds !== undefined
      ? Number(obj._seconds)
      : undefined;
  const nano =
    obj.nanoseconds !== undefined
      ? Number(obj.nanoseconds)
      : obj._nanoseconds !== undefined
      ? Number(obj._nanoseconds)
      : undefined;

  if (
    sec !== undefined &&
    nano !== undefined &&
    Number.isSafeInteger(sec) &&
    Number.isSafeInteger(nano)
  ) {
    return { seconds: sec, nanoseconds: nano };
  }
  return null;
}

/**
 * Deep canonical equality comparison:
 * - Case-insensitive for 0x hex strings
 * - Sorted key order for object properties
 * - Safe numeric and bigint equivalence
 * - Structural array comparison
 */
export function deepEqualCanonical(a: unknown, b: unknown): boolean {
  if (a === b) return true;

  if (a === null || a === undefined || b === null || b === undefined) {
    return a === b;
  }

  // Handle case-insensitive hex strings
  if (typeof a === 'string' && typeof b === 'string') {
    if (isHexString(a) && isHexString(b)) {
      return a.toLowerCase() === b.toLowerCase();
    }
    return a === b;
  }

  // Handle safe integer number vs bigint equivalence
  if (typeof a !== typeof b) {
    if (typeof a === 'bigint' && typeof b === 'number') {
      return Number.isSafeInteger(b) && a === BigInt(b);
    }
    if (typeof a === 'number' && typeof b === 'bigint') {
      return Number.isSafeInteger(a) && BigInt(a) === b;
    }
    return false;
  }

  // Arrays
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualCanonical(a[i], b[i])) return false;
    }
    return true;
  }

  // Objects
  if (typeof a === 'object' && typeof b === 'object') {
    // Timestamp comparison
    const tsA = getTimestampSecondsAndNanos(a);
    const tsB = getTimestampSecondsAndNanos(b);
    if (tsA && tsB) {
      return tsA.seconds === tsB.seconds && tsA.nanoseconds === tsB.nanoseconds;
    }

    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;

    const keysA = Object.keys(objA)
      .filter((k) => objA[k] !== undefined)
      .sort();
    const keysB = Object.keys(objB)
      .filter((k) => objB[k] !== undefined)
      .sort();

    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
      if (keysA[i] !== keysB[i]) return false;
      const key = keysA[i]!;
      if (!deepEqualCanonical(objA[key], objB[key])) return false;
    }
    return true;
  }

  return false;
}

/**
 * Validates canonical deep equality across all 15 immutable event fields:
 * - eventId
 * - chainId
 * - contractAddress (case-insensitive)
 * - eventName
 * - blockNumber
 * - blockHash (case-insensitive)
 * - transactionHash (case-insensitive)
 * - transactionIndex
 * - logIndex
 * - canonical
 * - timestamp (seconds and nanoseconds)
 * - args (canonical recursive)
 * - indexedParams (canonical recursive)
 * - nonIndexedParams (canonical recursive)
 * - entityKeys (sorted case-insensitive set)
 *
 * NOTE: Excludes mutable operational metadata `indexedAt`.
 */
export function areImmutableEventPayloadsEqual(
  existing: FirestoreBlockchainEvent,
  incoming: FirestoreBlockchainEvent
): boolean {
  if (!existing || !incoming) return false;

  // 1. eventId (case-insensitive hex / deterministic hash)
  if (existing.eventId.toLowerCase() !== incoming.eventId.toLowerCase()) return false;

  // 2. chainId
  if (existing.chainId !== incoming.chainId) return false;

  // 3. contractAddress (case-insensitive)
  if (existing.contractAddress.toLowerCase() !== incoming.contractAddress.toLowerCase()) return false;

  // 4. eventName
  if (existing.eventName !== incoming.eventName) return false;

  // 5. blockNumber
  if (existing.blockNumber !== incoming.blockNumber) return false;

  // 6. blockHash (case-insensitive)
  if (existing.blockHash.toLowerCase() !== incoming.blockHash.toLowerCase()) return false;

  // 7. transactionHash (case-insensitive)
  if (existing.transactionHash.toLowerCase() !== incoming.transactionHash.toLowerCase()) return false;

  // 8. transactionIndex
  if (existing.transactionIndex !== incoming.transactionIndex) return false;

  // 9. logIndex
  if (existing.logIndex !== incoming.logIndex) return false;

  // 10. canonical
  if (Boolean(existing.canonical) !== Boolean(incoming.canonical)) return false;

  // 11. timestamp
  const tsExisting = getTimestampSecondsAndNanos(existing.timestamp);
  const tsIncoming = getTimestampSecondsAndNanos(incoming.timestamp);
  if (!tsExisting || !tsIncoming) return false;
  if (
    tsExisting.seconds !== tsIncoming.seconds ||
    tsExisting.nanoseconds !== tsIncoming.nanoseconds
  ) {
    return false;
  }

  // 12. args
  if (!deepEqualCanonical(existing.args, incoming.args)) return false;

  // 13. indexedParams
  if (!deepEqualCanonical(existing.indexedParams, incoming.indexedParams)) return false;

  // 14. nonIndexedParams
  if (!deepEqualCanonical(existing.nonIndexedParams, incoming.nonIndexedParams)) return false;

  // 15. entityKeys (sorted set comparison, case-insensitive)
  const existingKeys = [...(existing.entityKeys || [])]
    .map((k) => String(k).toLowerCase())
    .sort();
  const incomingKeys = [...(incoming.entityKeys || [])]
    .map((k) => String(k).toLowerCase())
    .sort();
  if (existingKeys.length !== incomingKeys.length) return false;
  for (let i = 0; i < existingKeys.length; i++) {
    if (existingKeys[i] !== incomingKeys[i]) return false;
  }

  return true;
}

/**
 * gRPC status codes Firestore documents as retryable: DEADLINE_EXCEEDED (4),
 * RESOURCE_EXHAUSTED (8), ABORTED (10) and UNAVAILABLE (14).
 */
const TRANSIENT_FIRESTORE_CODES = new Set<unknown>([
  4, '4', 'DEADLINE_EXCEEDED', 'deadline-exceeded',
  8, '8', 'RESOURCE_EXHAUSTED', 'resource-exhausted',
  10, '10', 'ABORTED', 'aborted',
  14, '14', 'UNAVAILABLE', 'unavailable'
]);

/**
 * Checks whether an error (or any error in its cause chain) is a transient
 * Firestore failure. Such failures leave no partial state behind: event
 * writes and materialization are idempotent and the checkpoint only
 * advances after a whole chunk, so the chunk can simply be retried.
 */
export function isTransientFirestoreError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth++) {
    const e = current as { code?: unknown; cause?: unknown };
    if (TRANSIENT_FIRESTORE_CODES.has(e.code)) {
      return true;
    }
    current = e.cause;
  }
  return false;
}

/**
 * Checks whether an error represents a document collision or ALREADY_EXISTS condition.
 */
export function isAlreadyExistsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown; details?: unknown };
  if (
    e.code === 6 ||
    e.code === '6' ||
    e.code === 'ALREADY_EXISTS' ||
    e.code === 'already-exists'
  ) {
    return true;
  }
  const msg = typeof e.message === 'string' ? e.message.toLowerCase() : '';
  return (
    msg.includes('already exists') ||
    msg.includes('already_exists') ||
    msg.includes('document already exists')
  );
}

// =========================================
// ATOMIC CHECKPOINT LEASE FENCING HELPERS
// =========================================

export interface VerifiedLeaseWindow {
  checkpointId: string;
  leaseExpiresAtMs: number;
  maxReadTimeMs: number;
  safetyMarginMs: number;
  nowMs: () => number;
}

const DEFAULT_LEASE_SAFETY_MARGIN_MS = 0;

/**
 * Validates LeaseFencingToken structural fields upfront before starting transactions.
 */
export function validateLeaseFencingToken(token: LeaseFencingToken): {
  checkpointId: string;
  expectedVersion: number;
  leaseOwnerId: string;
  safetyMarginMs: number;
  nowMs: () => number;
} {
  if (!token || typeof token !== 'object') {
    throw new InvalidMetadataError('leaseFencing must be a non-null object.');
  }
  if (typeof token.checkpointId !== 'string' || token.checkpointId.trim().length === 0) {
    throw new InvalidMetadataError('leaseFencing.checkpointId must be a non-empty string.');
  }
  if (!Number.isSafeInteger(token.expectedVersion) || token.expectedVersion <= 0) {
    throw new InvalidMetadataError(
      `leaseFencing.expectedVersion must be a positive safe integer. Provided: ${String(token.expectedVersion)}.`
    );
  }
  if (typeof token.leaseOwnerId !== 'string' || token.leaseOwnerId.trim().length === 0) {
    throw new InvalidMetadataError('leaseFencing.leaseOwnerId must be a non-empty string.');
  }
  const safetyMarginMs = token.safetyMarginMs ?? DEFAULT_LEASE_SAFETY_MARGIN_MS;
  if (
    typeof safetyMarginMs !== 'number' ||
    !Number.isFinite(safetyMarginMs) ||
    safetyMarginMs < 0
  ) {
    throw new InvalidMetadataError('leaseFencing.safetyMarginMs must be a non-negative finite number.');
  }
  const nowMs = token.nowMs ?? Date.now;
  if (typeof nowMs !== 'function') {
    throw new InvalidMetadataError('leaseFencing.nowMs must be a function.');
  }
  return {
    checkpointId: token.checkpointId,
    expectedVersion: token.expectedVersion,
    leaseOwnerId: token.leaseOwnerId,
    safetyMarginMs,
    nowMs
  };
}

function extractStrictTimestampMillis(ts: unknown, checkpointId: string): number {
  if (!ts || typeof ts !== 'object') {
    throw new LeaseFencingError(checkpointId, 'Checkpoint leaseExpiresAt is missing or invalid.');
  }
  const obj = ts as { toMillis?: unknown; seconds?: unknown; nanoseconds?: unknown };
  if (typeof obj.toMillis !== 'function') {
    throw new LeaseFencingError(checkpointId, 'Checkpoint leaseExpiresAt lacks Firestore Timestamp interface.');
  }
  if (
    typeof obj.seconds !== 'number' ||
    !Number.isSafeInteger(obj.seconds) ||
    obj.seconds < 0 ||
    obj.seconds > MAX_SAFE_EPOCH_SECONDS
  ) {
    throw new LeaseFencingError(checkpointId, 'Checkpoint leaseExpiresAt has invalid seconds.');
  }
  if (
    typeof obj.nanoseconds !== 'number' ||
    !Number.isInteger(obj.nanoseconds) ||
    obj.nanoseconds < 0 ||
    obj.nanoseconds > 999_999_999
  ) {
    throw new LeaseFencingError(checkpointId, 'Checkpoint leaseExpiresAt has invalid nanoseconds.');
  }
  let millis: unknown;
  try {
    millis = (obj as { toMillis: () => unknown }).toMillis();
  } catch (err) {
    throw new LeaseFencingError(checkpointId, 'Checkpoint leaseExpiresAt failed evaluation.', err);
  }
  if (
    typeof millis !== 'number' ||
    !Number.isSafeInteger(millis) ||
    millis < 0 ||
    millis > MAX_SAFE_EPOCH_SECONDS * 1000 ||
    Math.floor(millis / 1000) !== obj.seconds
  ) {
    throw new LeaseFencingError(checkpointId, 'Checkpoint leaseExpiresAt produced invalid milliseconds.');
  }
  return millis;
}

function extractSnapshotReadTimeMs(snap: unknown): number {
  if (!snap || typeof snap !== 'object') return 0;
  const rt = (snap as { readTime?: unknown }).readTime;
  if (!rt || typeof rt !== 'object') return 0;
  const toMillis = (rt as { toMillis?: unknown }).toMillis;
  if (typeof toMillis !== 'function') return 0;
  try {
    const ms = (toMillis as () => unknown).call(rt);
    return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : 0;
  } catch {
    return 0;
  }
}

/**
 * Validates checkpoint existence, INGESTING status, version, leaseOwnerId, and
 * lease expiration inside an active Firestore transaction read phase.
 */
export function evaluateCheckpointFencingInTx(
  checkpointSnap: { exists: boolean; data(): unknown; readTime?: unknown },
  rawToken: LeaseFencingToken,
  additionalSnaps: Array<{ readTime?: unknown }> = []
): VerifiedLeaseWindow {
  const token = validateLeaseFencingToken(rawToken);
  const { checkpointId, expectedVersion, leaseOwnerId, safetyMarginMs, nowMs } = token;

  if (!checkpointSnap.exists) {
    throw new LeaseFencingError(
      checkpointId,
      `Checkpoint "${checkpointId}" does not exist during fenced transaction.`
    );
  }

  const cp = checkpointSnap.data() as Record<string, unknown> | undefined;
  if (!cp || typeof cp !== 'object') {
    throw new LeaseFencingError(checkpointId, `Checkpoint "${checkpointId}" document is malformed.`);
  }
  if (cp.status !== 'INGESTING') {
    throw new LeaseFencingError(
      checkpointId,
      `Checkpoint "${checkpointId}" status is "${String(cp.status)}", expected "INGESTING".`
    );
  }
  if (cp.version !== expectedVersion) {
    throw new LeaseFencingError(
      checkpointId,
      `Checkpoint "${checkpointId}" version mismatch: expected ${expectedVersion}, found ${String(cp.version)}.`
    );
  }
  if (typeof cp.leaseOwnerId !== 'string' || cp.leaseOwnerId !== leaseOwnerId) {
    throw new LeaseFencingError(
      checkpointId,
      `Checkpoint "${checkpointId}" lease owner mismatch.`
    );
  }

  const leaseExpiresAtMs = extractStrictTimestampMillis(cp.leaseExpiresAt, checkpointId);
  let maxReadTimeMs = extractSnapshotReadTimeMs(checkpointSnap);
  for (const s of additionalSnaps) {
    const rt = extractSnapshotReadTimeMs(s);
    if (rt > maxReadTimeMs) maxReadTimeMs = rt;
  }

  const effectiveNowMs = Math.max(nowMs(), maxReadTimeMs);
  if (leaseExpiresAtMs <= effectiveNowMs + safetyMarginMs) {
    throw new LeaseFencingError(
      checkpointId,
      `Checkpoint "${checkpointId}" lease expired or entered commit safety margin.`
    );
  }

  return { checkpointId, leaseExpiresAtMs, maxReadTimeMs, safetyMarginMs, nowMs };
}

/**
 * Synchronous pre-write re-check called immediately before tx.set/tx.create with no awaits
 * afterward. Bounds execution-delay races inside transaction callbacks; post-return network
 * commit transit remains an operational assumption bounded by safetyMarginMs.
 */
export function assertPreWriteLeaseUnexpired(window: VerifiedLeaseWindow): void {
  const effectiveNowMs = Math.max(window.nowMs(), window.maxReadTimeMs);
  if (window.leaseExpiresAtMs <= effectiveNowMs + window.safetyMarginMs) {
    throw new LeaseFencingError(
      window.checkpointId,
      `Checkpoint "${window.checkpointId}" lease expired before transaction writes were queued.`
    );
  }
}

export function computeIndexedBlockId(
  chainId: number,
  contractAddress: string,
  blockNumber: number
): string {
  const cpId = computeCheckpointId(chainId, contractAddress);
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    throw new InvalidMetadataError(`Invalid blockNumber for indexed_blocks: ${String(blockNumber)}.`);
  }
  return `${cpId}_${blockNumber}`;
}

export function validateRecoveryFencingToken(token: RecoveryFencingToken): {
  checkpointId: string;
  jobId: string;
  expectedVersion: number;
  leaseOwnerId: string;
  safetyMarginMs: number;
  nowMs: () => number;
} {
  const base = validateLeaseFencingToken(token);
  if (typeof token.jobId !== 'string' || token.jobId.trim().length === 0) {
    throw new InvalidMetadataError('recoveryFencing.jobId must be a non-empty string.');
  }
  return { ...base, jobId: token.jobId };
}

/**
 * Validates recovery checkpoint (RECOVERING + activeRecoveryJobId), recovery_jobs owner,
 * OCC version, and lease expiration inside an active Firestore transaction read phase.
 */
export function evaluateRecoveryFencingInTx(
  checkpointSnap: { exists: boolean; data(): unknown; readTime?: unknown },
  recoveryJobSnap: { exists: boolean; data(): unknown; readTime?: unknown } | undefined,
  rawToken: RecoveryFencingToken,
  additionalSnaps: Array<{ readTime?: unknown }> = []
): VerifiedLeaseWindow {
  const token = validateRecoveryFencingToken(rawToken);
  const { checkpointId, jobId, expectedVersion, leaseOwnerId, safetyMarginMs, nowMs } = token;

  if (!checkpointSnap.exists) {
    throw new LeaseFencingError(
      checkpointId,
      `Checkpoint "${checkpointId}" does not exist during fenced recovery transaction.`
    );
  }
  const cp = checkpointSnap.data() as Record<string, unknown> | undefined;
  if (!cp || typeof cp !== 'object') {
    throw new LeaseFencingError(checkpointId, `Checkpoint "${checkpointId}" document is malformed.`);
  }
  if (cp.status !== 'RECOVERING') {
    throw new LeaseFencingError(
      checkpointId,
      `Checkpoint "${checkpointId}" status is "${String(cp.status)}", expected "RECOVERING".`
    );
  }
  if (cp.activeRecoveryJobId !== jobId) {
    throw new LeaseFencingError(
      checkpointId,
      `Checkpoint "${checkpointId}" activeRecoveryJobId mismatch.`
    );
  }
  if (cp.version !== expectedVersion) {
    throw new LeaseFencingError(
      checkpointId,
      `Checkpoint "${checkpointId}" version mismatch during recovery: expected ${expectedVersion}, found ${String(cp.version)}.`
    );
  }
  if (typeof cp.leaseOwnerId !== 'string' || cp.leaseOwnerId !== leaseOwnerId) {
    throw new LeaseFencingError(
      checkpointId,
      `Checkpoint "${checkpointId}" recovery lease owner mismatch.`
    );
  }

  if (recoveryJobSnap !== undefined) {
    if (!recoveryJobSnap.exists) {
      throw new LeaseFencingError(checkpointId, `Recovery job "${jobId}" does not exist.`);
    }
    const job = recoveryJobSnap.data() as Record<string, unknown> | undefined;
    if (!job || typeof job !== 'object' || job.leaseOwnerId !== leaseOwnerId || job.jobId !== jobId) {
      throw new LeaseFencingError(checkpointId, `Recovery job "${jobId}" lease owner mismatch.`);
    }
  }

  const leaseExpiresAtMs = extractStrictTimestampMillis(cp.leaseExpiresAt, checkpointId);
  let maxReadTimeMs = extractSnapshotReadTimeMs(checkpointSnap);
  if (recoveryJobSnap) {
    const jobRt = extractSnapshotReadTimeMs(recoveryJobSnap);
    if (jobRt > maxReadTimeMs) maxReadTimeMs = jobRt;
  }
  for (const s of additionalSnaps) {
    const rt = extractSnapshotReadTimeMs(s);
    if (rt > maxReadTimeMs) maxReadTimeMs = rt;
  }

  const effectiveNowMs = Math.max(nowMs(), maxReadTimeMs);
  if (leaseExpiresAtMs <= effectiveNowMs + safetyMarginMs) {
    throw new LeaseFencingError(
      checkpointId,
      `Checkpoint "${checkpointId}" recovery lease expired or entered commit safety margin.`
    );
  }

  return { checkpointId, leaseExpiresAtMs, maxReadTimeMs, safetyMarginMs, nowMs };
}

// =========================================
// FIRESTORE SERVICE IMPLEMENTATION
// =========================================

export interface FirestoreServiceOptions {
  config?: IndexerConfig;
  firestoreInstance?: FirebaseFirestore.Firestore;
}

class FirestoreServiceImpl implements FirestoreService {
  private readonly db: FirebaseFirestore.Firestore;

  constructor(db: FirebaseFirestore.Firestore) {
    this.db = db;
  }

  public isInitialized(): boolean {
    return true;
  }

  public getFirestore(): FirebaseFirestore.Firestore {
    return this.db;
  }

  /**
   * Persists decoded blockchain events into `blockchain_events` collection.
   * - Enforces maximum 250 write operations per batch.
   * - Automatically chunks larger event arrays.
   * - Pre-checks existing documents to skip identical events without rewriting (no merge:true).
   * - Validates complete immutable payload deep equality for idempotency.
   * - Enforces atomic create() semantics to prevent concurrent overwrite races.
   * - Reconciles ALREADY_EXISTS races via re-read payload verification.
   * - Emits PartialBatchWriteError with exact committed/failed metrics on failure.
   */
  public async saveEvents(
    events: DecodedEvent[],
    blockTimestampSeconds: number | bigint | string,
    options?: SaveEventsOptions
  ): Promise<BatchWriteResult> {
    if (options?.leaseFencing !== undefined) {
      validateLeaseFencingToken(options.leaseFencing);
    }

    if (!events || events.length === 0) {
      return { totalEvents: 0, committedBatches: 0, eventIds: [] };
    }

    // 1. Validate block timestamp strictly before proceeding
    const blockTimestamp = validateAndConvertTimestamp(blockTimestampSeconds);
    const indexedAt = Timestamp.now();

    // 2. Map decoded events to canonical Firestore documents
    const mappedEvents: FirestoreBlockchainEvent[] = events.map((event) =>
      mapDecodedEventToFirestoreEvent(event, blockTimestamp, indexedAt)
    );

    // 3. Partition mapped events into chunks of MAX_BATCH_SIZE (<= 250)
    const chunks: FirestoreBlockchainEvent[][] = [];
    for (let i = 0; i < mappedEvents.length; i += MAX_BATCH_SIZE) {
      chunks.push(mappedEvents.slice(i, i + MAX_BATCH_SIZE));
    }

    const allCommittedEventIds: string[] = [];
    const allAlreadyPresentEventIds: string[] = [];
    let committedBatches = 0;

    const eventsCollection = this.db.collection(COLLECTION_BLOCKCHAIN_EVENTS);

    // Fenced path: atomic Firestore transaction validating checkpoint lease & expiration
    if (options?.leaseFencing) {
      const fencing = options.leaseFencing;
      const checkpointRef = this.db
        .collection(COLLECTION_INDEXER_CHECKPOINTS)
        .doc(fencing.checkpointId);

      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
        const chunk = chunks[chunkIndex]!;
        const seenChunkMap = new Map<string, FirestoreBlockchainEvent>();
        for (const item of chunk) {
          const existingInChunk = seenChunkMap.get(item.eventId);
          if (existingInChunk) {
            if (!areImmutableEventPayloadsEqual(existingInChunk, item)) {
              throw new ConflictingEventError(
                item.eventId,
                `Conflicting duplicate event detected within batch for ID "${item.eventId}".`
              );
            }
          } else {
            seenChunkMap.set(item.eventId, item);
          }
        }

        const uniqueChunkItems = Array.from(seenChunkMap.values());
        let chunkCreatedIds: string[] = [];
        let chunkAlreadyPresentIds: string[] = [];

        try {
          const committedInTx = await this.db.runTransaction(async (tx) => {
            const eventRefs = uniqueChunkItems.map((item) => eventsCollection.doc(item.eventId));
            const [checkpointSnap, ...eventSnaps] = await Promise.all([
              tx.get(checkpointRef),
              ...eventRefs.map((ref) => tx.get(ref))
            ]);

            const leaseWindow = evaluateCheckpointFencingInTx(checkpointSnap, fencing, eventSnaps);

            const missingItems: Array<{
              item: FirestoreBlockchainEvent;
              ref: FirebaseFirestore.DocumentReference;
            }> = [];
            const presentIds: string[] = [];

            for (let i = 0; i < uniqueChunkItems.length; i++) {
              const item = uniqueChunkItems[i]!;
              const snap = eventSnaps[i];
              if (snap && snap.exists) {
                const existingData = snap.data() as FirestoreBlockchainEvent;
                if (!areImmutableEventPayloadsEqual(existingData, item)) {
                  throw new ConflictingEventError(
                    item.eventId,
                    `Conflicting event detected for ID "${item.eventId}". Existing and incoming payloads differ in immutable fields.`
                  );
                }
                presentIds.push(item.eventId);
              } else {
                missingItems.push({ item, ref: eventRefs[i]! });
              }
            }

            if (missingItems.length === 0) {
              chunkAlreadyPresentIds = presentIds;
              chunkCreatedIds = [];
              return 0;
            }

            // Synchronous pre-write expiration check (no awaits after this point)
            assertPreWriteLeaseUnexpired(leaseWindow);

            const txCreate = (tx as unknown as {
              create?: (ref: FirebaseFirestore.DocumentReference, data: unknown) => void;
            }).create;

            for (const { item, ref } of missingItems) {
              if (typeof txCreate === 'function') {
                txCreate.call(tx, ref, item);
              } else {
                tx.set(ref, item);
              }
            }

            chunkAlreadyPresentIds = presentIds;
            chunkCreatedIds = missingItems.map(({ item }) => item.eventId);
            return 1;
          });

          committedBatches += committedInTx;
          allCommittedEventIds.push(...chunkCreatedIds);
          allAlreadyPresentEventIds.push(...chunkAlreadyPresentIds);
        } catch (err: unknown) {
          if (err instanceof FirestoreError) {
            throw err;
          }
          throw new PartialBatchWriteError(
            `Failed to commit fenced batch of ${uniqueChunkItems.length} blockchain events (chunk ${chunkIndex + 1}/${chunks.length}): ${sanitizeErrorMessage(err)}`,
            {
              committedBatches,
              committedEventIds: [...allCommittedEventIds],
              alreadyPresentEventIds: [...allAlreadyPresentEventIds],
              failedBatchIndex: chunkIndex,
              failedEventIds: uniqueChunkItems.map((item) => item.eventId),
              cause: err
            }
          );
        }
      }

      return {
        totalEvents: mappedEvents.length,
        committedBatches,
        eventIds: mappedEvents.map((item) => item.eventId)
      };
    }

    // 4. Process each chunk
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
      const chunk = chunks[chunkIndex]!;

      // Deduplicate items within the chunk and check for intra-chunk conflicts
      const seenChunkMap = new Map<string, FirestoreBlockchainEvent>();
      for (const item of chunk) {
        const existingInChunk = seenChunkMap.get(item.eventId);
        if (existingInChunk) {
          if (!areImmutableEventPayloadsEqual(existingInChunk, item)) {
            throw new ConflictingEventError(
              item.eventId,
              `Conflicting duplicate event detected within batch for ID "${item.eventId}".`
            );
          }
        } else {
          seenChunkMap.set(item.eventId, item);
        }
      }

      const uniqueChunkItems = Array.from(seenChunkMap.values());
      let pendingItems = uniqueChunkItems;
      const chunkAlreadyPresentIds: string[] = [];
      const chunkCreatedIds: string[] = [];
      let chunkResolved = false;

      // Bounded reconciliation loop to handle concurrent collisions safely
      for (let attempt = 1; attempt <= MAX_RECONCILIATION_ATTEMPTS; attempt++) {
        const pendingDocRefs = pendingItems.map((item) => eventsCollection.doc(item.eventId));

        let snapshots: FirebaseFirestore.DocumentSnapshot[];
        try {
          snapshots = await this.db.getAll(...pendingDocRefs);
        } catch (err: unknown) {
          throw new PartialBatchWriteError(
            `Failed to read document snapshots during reconciliation (chunk ${chunkIndex + 1}/${chunks.length}, attempt ${attempt}): ${sanitizeErrorMessage(err)}`,
            {
              committedBatches,
              committedEventIds: [...allCommittedEventIds, ...chunkCreatedIds],
              alreadyPresentEventIds: [...allAlreadyPresentEventIds, ...chunkAlreadyPresentIds],
              failedBatchIndex: chunkIndex,
              failedEventIds: pendingItems.map((item) => item.eventId),
              cause: err
            }
          );
        }

        const missingItems: FirestoreBlockchainEvent[] = [];
        for (let i = 0; i < pendingItems.length; i++) {
          const item = pendingItems[i]!;
          const snap = snapshots[i];

          if (snap && snap.exists) {
            const existingData = snap.data() as FirestoreBlockchainEvent;
            if (!areImmutableEventPayloadsEqual(existingData, item)) {
              throw new ConflictingEventError(
                item.eventId,
                `Conflicting event detected for ID "${item.eventId}". Existing and incoming payloads differ in immutable fields.`
              );
            }
            if (!chunkAlreadyPresentIds.includes(item.eventId)) {
              chunkAlreadyPresentIds.push(item.eventId);
            }
          } else {
            missingItems.push(item);
          }
        }

        // If no documents are missing, the chunk is fully resolved
        if (missingItems.length === 0) {
          chunkResolved = true;
          break;
        }

        // Create all missing documents using one atomic WriteBatch with create()
        const batch = this.db.batch();
        for (const item of missingItems) {
          const ref = eventsCollection.doc(item.eventId);
          batch.create(ref, item);
        }

        try {
          await batch.commit();
          committedBatches++;
          for (const item of missingItems) {
            chunkCreatedIds.push(item.eventId);
          }
          chunkResolved = true;
          break; // Successfully created all missing items
        } catch (err: unknown) {
          if (isAlreadyExistsError(err)) {
            // Concurrent collision: some document was created between getAll() and batch.commit().
            // Do not assume any writes from that batch succeeded (atomic batch rollback).
            // Re-evaluate pendingItems as missingItems on the next attempt.
            pendingItems = missingItems;
            continue;
          }

          // Unrelated batch commit failure
          throw new PartialBatchWriteError(
            `Failed to commit batch of ${missingItems.length} blockchain events (chunk ${chunkIndex + 1}/${chunks.length}, attempt ${attempt}): ${sanitizeErrorMessage(err)}`,
            {
              committedBatches,
              committedEventIds: [...allCommittedEventIds, ...chunkCreatedIds],
              alreadyPresentEventIds: [...allAlreadyPresentEventIds, ...chunkAlreadyPresentIds],
              failedBatchIndex: chunkIndex,
              failedEventIds: missingItems.map((item) => item.eventId),
              cause: err
            }
          );
        }
      }

      if (!chunkResolved) {
        throw new PartialBatchWriteError(
          `Exceeded maximum reconciliation attempts (${MAX_RECONCILIATION_ATTEMPTS}) for chunk ${chunkIndex + 1}/${chunks.length}. Some events remain unresolved.`,
          {
            committedBatches,
            committedEventIds: [...allCommittedEventIds, ...chunkCreatedIds],
            alreadyPresentEventIds: [...allAlreadyPresentEventIds, ...chunkAlreadyPresentIds],
            failedBatchIndex: chunkIndex,
            failedEventIds: pendingItems.map((item) => item.eventId)
          }
        );
      }

      allCommittedEventIds.push(...chunkCreatedIds);
      allAlreadyPresentEventIds.push(...chunkAlreadyPresentIds);
    }

    return {
      totalEvents: mappedEvents.length,
      committedBatches,
      eventIds: mappedEvents.map((item) => item.eventId)
    };
  }

  /**
   * Retrieves an indexer checkpoint for a given chainId and contractAddress.
   */
  public async getCheckpoint(
    chainId: number,
    contractAddress: string
  ): Promise<IndexerCheckpoint | null> {
    const checkpointId = computeCheckpointId(chainId, contractAddress);
    const docRef = this.db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);

    try {
      const snap = await docRef.get();
      if (!snap.exists) {
        return null;
      }
      return snap.data() as IndexerCheckpoint;
    } catch (err: unknown) {
      throw new FirestoreError(
        `Failed to retrieve checkpoint "${checkpointId}": ${sanitizeErrorMessage(err)}`,
        err
      );
    }
  }

  /**
   * Creates an initial checkpoint with version 1.
   */
  public async createCheckpoint(
    checkpoint: Omit<IndexerCheckpoint, 'version' | 'updatedAt'>
  ): Promise<IndexerCheckpoint> {
    const checkpointId = computeCheckpointId(checkpoint.chainId, checkpoint.contractAddress);
    const docRef = this.db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);

    const initialCheckpoint: IndexerCheckpoint = {
      ...checkpoint,
      contractAddress: checkpoint.contractAddress.toLowerCase(),
      version: 1,
      updatedAt: Timestamp.now()
    };

    try {
      await this.db.runTransaction(async (transaction) => {
        const snap = await transaction.get(docRef);
        if (snap.exists) {
          throw new FirestoreError(
            `Checkpoint "${checkpointId}" already exists. Use updateCheckpoint() to update.`
          );
        }
        transaction.set(docRef, initialCheckpoint);
      });

      return initialCheckpoint;
    } catch (err: unknown) {
      if (err instanceof FirestoreError) throw err;
      throw new FirestoreError(
        `Failed to create checkpoint "${checkpointId}": ${sanitizeErrorMessage(err)}`,
        err
      );
    }
  }

  /**
   * Updates an existing checkpoint using Optimistic Concurrency Control (OCC).
   * Rejects if existing version != expectedVersion.
   * Increments version monotonically.
   */
  public async updateCheckpoint(
    checkpoint: Omit<IndexerCheckpoint, 'updatedAt'>,
    expectedVersion: number,
    options?: UpdateCheckpointOptions
  ): Promise<IndexerCheckpoint> {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion <= 0) {
      throw new InvalidMetadataError(
        `expectedVersion must be a positive safe integer. Provided: ${expectedVersion}.`
      );
    }
    if (options?.leaseFencing !== undefined) {
      validateLeaseFencingToken(options.leaseFencing);
    }

    const checkpointId = computeCheckpointId(checkpoint.chainId, checkpoint.contractAddress);
    if (options?.leaseFencing && options.leaseFencing.checkpointId !== checkpointId) {
      throw new InvalidMetadataError(
        `leaseFencing.checkpointId "${options.leaseFencing.checkpointId}" disagrees with target checkpoint "${checkpointId}".`
      );
    }

    const docRef = this.db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);

    let updatedCheckpoint: IndexerCheckpoint;

    try {
      await this.db.runTransaction(async (transaction) => {
        const snap = await transaction.get(docRef);

        if (!snap.exists) {
          throw new CheckpointNotFoundError(checkpointId);
        }

        const currentData = snap.data() as IndexerCheckpoint;

        // OCC Version check
        if (currentData.version !== expectedVersion) {
          throw new CheckpointVersionConflictError(
            checkpointId,
            expectedVersion,
            currentData.version
          );
        }

        let leaseWindow: VerifiedLeaseWindow | undefined;
        if (options?.leaseFencing) {
          leaseWindow = evaluateCheckpointFencingInTx(snap, options.leaseFencing);
        }

        updatedCheckpoint = {
          ...checkpoint,
          contractAddress: checkpoint.contractAddress.toLowerCase(),
          version: currentData.version + 1,
          updatedAt: Timestamp.now()
        };

        if (leaseWindow) {
          assertPreWriteLeaseUnexpired(leaseWindow);
        }

        transaction.set(docRef, updatedCheckpoint);
      });

      return updatedCheckpoint!;
    } catch (err: unknown) {
      if (err instanceof FirestoreError) throw err;
      throw new FirestoreError(
        `Failed to update checkpoint "${checkpointId}": ${sanitizeErrorMessage(err)}`,
        err
      );
    }
  }

  /**
   * Persists scanned canonical block headers (including empty blocks) into `indexed_blocks`
   * in bounded transactions (<= MAX_INDEXED_BLOCKS_PER_TX per tx) under optional lease fencing.
   */
  public async saveIndexedBlocks(
    chainId: number,
    contractAddress: string,
    blocks: IndexedBlockInput[],
    options?: SaveEventsOptions
  ): Promise<number> {
    if (options?.leaseFencing !== undefined) {
      validateLeaseFencingToken(options.leaseFencing);
    }
    const checkpointId = computeCheckpointId(chainId, contractAddress);
    if (!blocks || blocks.length === 0) return 0;

    const normContract = contractAddress.toLowerCase();
    const recordedAt = Timestamp.now();
    const col = this.db.collection(COLLECTION_INDEXED_BLOCKS);
    const cpRef = this.db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);
    let saved = 0;

    for (let i = 0; i < blocks.length; i += MAX_INDEXED_BLOCKS_PER_TX) {
      const slice = blocks.slice(i, i + MAX_INDEXED_BLOCKS_PER_TX);
      const records: IndexedBlockRecord[] = slice.map((b) => ({
        id: computeIndexedBlockId(chainId, normContract, b.number),
        chainId,
        contractAddress: normContract,
        blockNumber: b.number,
        blockHash: b.hash.toLowerCase(),
        parentHash: b.parentHash.toLowerCase(),
        timestamp: validateAndConvertTimestamp(b.timestamp),
        recordedAt
      }));

      try {
        await this.db.runTransaction(async (tx) => {
          let leaseWindow: VerifiedLeaseWindow | undefined;
          if (options?.leaseFencing) {
            const cpSnap = await tx.get(cpRef);
            leaseWindow = evaluateCheckpointFencingInTx(cpSnap, options.leaseFencing);
            assertPreWriteLeaseUnexpired(leaseWindow);
          }

          for (const rec of records) {
            tx.set(col.doc(rec.id), rec);
          }
        });
        saved += records.length;
      } catch (err: unknown) {
        if (err instanceof FirestoreError) throw err;
        throw new FirestoreError(
          `Failed to save indexed_blocks chunk for "${checkpointId}": ${sanitizeErrorMessage(err)}`,
          err
        );
      }
    }

    return saved;
  }

  public async getIndexedBlock(
    chainId: number,
    contractAddress: string,
    blockNumber: number
  ): Promise<IndexedBlockRecord | null> {
    const id = computeIndexedBlockId(chainId, contractAddress, blockNumber);
    try {
      const snap = await this.db.collection(COLLECTION_INDEXED_BLOCKS).doc(id).get();
      if (!snap.exists) return null;
      return snap.data() as IndexedBlockRecord;
    } catch (err: unknown) {
      throw new FirestoreError(
        `Failed to fetch indexed_blocks entry "${id}": ${sanitizeErrorMessage(err)}`,
        err
      );
    }
  }

  public async getEarliestIndexedBlock(
    chainId: number,
    contractAddress: string
  ): Promise<IndexedBlockRecord | null> {
    computeCheckpointId(chainId, contractAddress);
    const normContract = contractAddress.toLowerCase();
    try {
      const snap = await this.db
        .collection(COLLECTION_INDEXED_BLOCKS)
        .where('chainId', '==', chainId)
        .where('contractAddress', '==', normContract)
        .orderBy('blockNumber', 'asc')
        .limit(1)
        .get();
      if (snap.empty || !snap.docs[0]) return null;
      return snap.docs[0].data() as IndexedBlockRecord;
    } catch (err: unknown) {
      throw new FirestoreError(
        `Failed to query earliest indexed block: ${sanitizeErrorMessage(err)}`,
        err
      );
    }
  }

  public async pruneIndexedBlocksBelow(
    chainId: number,
    contractAddress: string,
    minBlockToKeep: number,
    options?: SaveEventsOptions,
    limit = MAX_INDEXED_BLOCKS_PER_TX
  ): Promise<number> {
    computeCheckpointId(chainId, contractAddress);
    if (!Number.isSafeInteger(minBlockToKeep) || minBlockToKeep <= 0) return 0;
    const normContract = contractAddress.toLowerCase();
    const boundedLimit = Math.max(1, Math.min(limit, MAX_INDEXED_BLOCKS_PER_TX));

    try {
      const querySnap = await this.db
        .collection(COLLECTION_INDEXED_BLOCKS)
        .where('chainId', '==', chainId)
        .where('contractAddress', '==', normContract)
        .where('blockNumber', '<', minBlockToKeep)
        .orderBy('blockNumber', 'asc')
        .limit(boundedLimit)
        .get();

      if (querySnap.empty) return 0;
      const refs = querySnap.docs.map((d) => d.ref);

      if (options?.leaseFencing) {
        const cpRef = this.db
          .collection(COLLECTION_INDEXER_CHECKPOINTS)
          .doc(options.leaseFencing.checkpointId);
        await this.db.runTransaction(async (tx) => {
          const cpSnap = await tx.get(cpRef);
          const leaseWindow = evaluateCheckpointFencingInTx(cpSnap, options.leaseFencing!);
          assertPreWriteLeaseUnexpired(leaseWindow);
          for (const ref of refs) {
            tx.delete(ref);
          }
        });
      } else {
        const batch = this.db.batch();
        for (const ref of refs) {
          batch.delete(ref);
        }
        await batch.commit();
      }
      return refs.length;
    } catch (err: unknown) {
      if (err instanceof FirestoreError) throw err;
      throw new FirestoreError(
        `Failed to prune indexed_blocks below ${minBlockToKeep}: ${sanitizeErrorMessage(err)}`,
        err
      );
    }
  }

  public async deleteIndexedBlocksAbove(
    chainId: number,
    contractAddress: string,
    afterBlock: number,
    recoveryFencing: RecoveryFencingToken,
    limit = MAX_INDEXED_BLOCKS_PER_TX
  ): Promise<number> {
    computeCheckpointId(chainId, contractAddress);
    validateRecoveryFencingToken(recoveryFencing);
    const normContract = contractAddress.toLowerCase();
    const boundedLimit = Math.max(1, Math.min(limit, MAX_INDEXED_BLOCKS_PER_TX));

    try {
      const querySnap = await this.db
        .collection(COLLECTION_INDEXED_BLOCKS)
        .where('chainId', '==', chainId)
        .where('contractAddress', '==', normContract)
        .where('blockNumber', '>', afterBlock)
        .orderBy('blockNumber', 'asc')
        .limit(boundedLimit)
        .get();

      if (querySnap.empty) return 0;
      const refs = querySnap.docs.map((d) => d.ref);
      const cpRef = this.db
        .collection(COLLECTION_INDEXER_CHECKPOINTS)
        .doc(recoveryFencing.checkpointId);
      const jobRef = this.db.collection(COLLECTION_RECOVERY_JOBS).doc(recoveryFencing.jobId);

      await this.db.runTransaction(async (tx) => {
        const [cpSnap, jobSnap] = await Promise.all([tx.get(cpRef), tx.get(jobRef)]);
        const leaseWindow = evaluateRecoveryFencingInTx(cpSnap, jobSnap, recoveryFencing);
        assertPreWriteLeaseUnexpired(leaseWindow);
        for (const ref of refs) {
          tx.delete(ref);
        }
      });
      return refs.length;
    } catch (err: unknown) {
      if (err instanceof FirestoreError) throw err;
      throw new FirestoreError(
        `Failed to delete orphaned indexed_blocks above ${afterBlock}: ${sanitizeErrorMessage(err)}`,
        err
      );
    }
  }

  /**
   * Recovery-only operation to re-promote previously orphaned blockchain_events (canonical: false -> true)
   * on Fork A -> Fork B -> Fork A re-orgs after strict cryptographic & payload verification against
   * newly fetched replacement logs and verified block headers.
   */
  public async promoteEventsForRecovery(
    candidates: RecoveryPromoteCandidate[],
    recoveryFencing: RecoveryFencingToken
  ): Promise<{ promotedCount: number; alreadyCanonicalCount: number }> {
    validateRecoveryFencingToken(recoveryFencing);
    if (!candidates || candidates.length === 0) {
      return { promotedCount: 0, alreadyCanonicalCount: 0 };
    }

    const cpRef = this.db
      .collection(COLLECTION_INDEXER_CHECKPOINTS)
      .doc(recoveryFencing.checkpointId);
    const jobRef = this.db.collection(COLLECTION_RECOVERY_JOBS).doc(recoveryFencing.jobId);
    const eventsCol = this.db.collection(COLLECTION_BLOCKCHAIN_EVENTS);

    let totalPromoted = 0;
    let totalAlready = 0;

    // Re-decode & map every candidate upfront outside tx
    const verifiedIncoming: FirestoreBlockchainEvent[] = candidates.map((c) => {
      const dec = c.decoded;
      const redecoded = decodeEventLog(
        {
          address: dec.contractAddress,
          blockHash: c.verifiedBlockHash,
          blockNumber: dec.blockNumber,
          transactionHash: dec.transactionHash,
          transactionIndex: dec.transactionIndex,
          logIndex: dec.logIndex,
          topics: c.rawTopics,
          data: c.rawData
        },
        {
          chainId: dec.chainId,
          expectedContractAddress: dec.contractAddress
        }
      );

      if (!redecoded.success || redecoded.event.eventId !== dec.eventId) {
        throw new InvalidMetadataError(
          `Canonical promotion validation failed during log re-decoding for event "${dec.eventId}".`
        );
      }

      return mapDecodedEventToFirestoreEvent(
        redecoded.event,
        validateAndConvertTimestamp(c.blockTimestampSeconds),
        Timestamp.now()
      );
    });

    const PROMOTE_PAGE_SIZE = 80;
    for (let i = 0; i < verifiedIncoming.length; i += PROMOTE_PAGE_SIZE) {
      const slice = verifiedIncoming.slice(i, i + PROMOTE_PAGE_SIZE);
      const refs = slice.map((item) => eventsCol.doc(item.eventId));

      const counts = await this.db.runTransaction(async (tx) => {
        const [cpSnap, jobSnap, ...eventSnaps] = await Promise.all([
          tx.get(cpRef),
          tx.get(jobRef),
          ...refs.map((r) => tx.get(r))
        ]);
        const leaseWindow = evaluateRecoveryFencingInTx(cpSnap, jobSnap, recoveryFencing, eventSnaps);

        const toPromote: Array<{ ref: FirebaseFirestore.DocumentReference; updated: FirestoreBlockchainEvent }> = [];
        let already = 0;

        for (let idx = 0; idx < slice.length; idx++) {
          const incoming = slice[idx]!;
          const snap = eventSnaps[idx];
          if (!snap || !snap.exists) {
            // Document does not exist yet; Step 6 will create it via saveEvents
            continue;
          }
          const existing = snap.data() as FirestoreBlockchainEvent;
          // Compare all 14 immutable payload fields strictly (treating canonical as mutable canonicality flag)
          if (!areImmutableEventPayloadsEqual({ ...existing, canonical: true }, { ...incoming, canonical: true })) {
            throw new ConflictingEventError(
              incoming.eventId,
              `Cannot promote event "${incoming.eventId}": stored immutable fields disagree with canonical replacement log.`
            );
          }
          if (existing.canonical) {
            already++;
          } else {
            toPromote.push({
              ref: refs[idx]!,
              updated: { ...existing, canonical: true, indexedAt: incoming.indexedAt }
            });
          }
        }

        if (toPromote.length > 0) {
          assertPreWriteLeaseUnexpired(leaseWindow);
          for (const item of toPromote) {
            tx.set(item.ref, item.updated);
          }
        }

        return { promoted: toPromote.length, already };
      });

      totalPromoted += counts.promoted;
      totalAlready += counts.already;
    }

    return { promotedCount: totalPromoted, alreadyCanonicalCount: totalAlready };
  }
}

class UninitializedFirestoreService implements FirestoreService {
  public isInitialized(): boolean {
    return false;
  }

  public getFirestore(): FirebaseFirestore.Firestore {
    throw new FirestoreAuthError(
      'Missing Firebase Project ID. Must set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT environment variable.'
    );
  }

  public async saveEvents(): Promise<BatchWriteResult> {
    throw new FirestoreAuthError(
      'Missing Firebase Project ID. Must set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT environment variable.'
    );
  }

  public async getCheckpoint(): Promise<IndexerCheckpoint | null> {
    throw new FirestoreAuthError(
      'Missing Firebase Project ID. Must set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT environment variable.'
    );
  }

  public async createCheckpoint(): Promise<IndexerCheckpoint> {
    throw new FirestoreAuthError(
      'Missing Firebase Project ID. Must set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT environment variable.'
    );
  }

  public async updateCheckpoint(): Promise<IndexerCheckpoint> {
    throw new FirestoreAuthError(
      'Missing Firebase Project ID. Must set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT environment variable.'
    );
  }

  public async saveIndexedBlocks(): Promise<number> {
    throw new FirestoreAuthError(
      'Missing Firebase Project ID. Must set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT environment variable.'
    );
  }

  public async getIndexedBlock(): Promise<IndexedBlockRecord | null> {
    throw new FirestoreAuthError(
      'Missing Firebase Project ID. Must set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT environment variable.'
    );
  }

  public async getEarliestIndexedBlock(): Promise<IndexedBlockRecord | null> {
    throw new FirestoreAuthError(
      'Missing Firebase Project ID. Must set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT environment variable.'
    );
  }

  public async pruneIndexedBlocksBelow(): Promise<number> {
    throw new FirestoreAuthError(
      'Missing Firebase Project ID. Must set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT environment variable.'
    );
  }

  public async deleteIndexedBlocksAbove(): Promise<number> {
    throw new FirestoreAuthError(
      'Missing Firebase Project ID. Must set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT environment variable.'
    );
  }

  public async promoteEventsForRecovery(): Promise<{ promotedCount: number; alreadyCanonicalCount: number }> {
    throw new FirestoreAuthError(
      'Missing Firebase Project ID. Must set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT environment variable.'
    );
  }
}

/**
 * Factory to create FirestoreService instance.
 * Accepts optional injectable Firestore instance (for unit tests) or IndexerConfig.
 */
export function createFirestoreService(
  options: FirestoreServiceOptions = {}
): FirestoreService {
  // 1. Dependency injection path (hermetic testing without cloud credentials)
  if (options.firestoreInstance) {
    return new FirestoreServiceImpl(options.firestoreInstance);
  }

  // 2. Real Firestore initialization using configuration
  const config = options.config ?? loadConfig();

  const projectId =
    config.firebaseProjectId ||
    process.env.FIREBASE_PROJECT_ID ||
    process.env.GCLOUD_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT;

  if (!projectId) {
    return new UninitializedFirestoreService();
  }

  try {
    let app: admin.app.App;

    if (admin.apps.length > 0 && admin.apps[0]) {
      app = admin.apps[0];
    } else {
      const appOptions: admin.AppOptions = { projectId };

      if (config.serviceAccountPath) {
        if (!fs.existsSync(config.serviceAccountPath)) {
          throw new FirestoreAuthError(
            `Service account file not found at path: "${sanitizeErrorMessage(config.serviceAccountPath)}"`
          );
        }
        const serviceAccountJson = JSON.parse(
          fs.readFileSync(config.serviceAccountPath, 'utf8')
        );
        appOptions.credential = admin.credential.cert(serviceAccountJson);
      }

      app = admin.initializeApp(appOptions);
    }

    const firestore = admin.firestore(app);
    return new FirestoreServiceImpl(firestore);
  } catch (err: unknown) {
    if (err instanceof FirestoreError) throw err;
    throw new FirestoreAuthError(
      `Firebase Admin initialization failed: ${sanitizeErrorMessage(err)}`,
      err
    );
  }
}
