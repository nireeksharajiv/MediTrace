/**
 * MediTrace Firestore Database Integration & Canonical Event Store Types
 */

import type { Timestamp } from 'firebase-admin/firestore';
import type { DecodedEvent } from '../events/index.js';

// =========================================
// CUSTOM FIRESTORE ERRORS
// =========================================

export class FirestoreError extends Error {
  public readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'FirestoreError';
    if (cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: cause,
        enumerable: false,
        writable: true,
        configurable: true
      });
    }
  }
}

export class FirestoreAuthError extends FirestoreError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'FirestoreAuthError';
  }
}

export class ConflictingEventError extends FirestoreError {
  public readonly eventId: string;
  constructor(eventId: string, message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'ConflictingEventError';
    this.eventId = eventId;
  }
}

export class PartialBatchWriteError extends FirestoreError {
  public readonly committedBatches: number;
  public readonly committedEventIds: string[];
  public readonly alreadyPresentEventIds: string[];
  public readonly failedBatchIndex: number;
  public readonly failedEventIds: string[];

  constructor(
    message: string,
    details: {
      committedBatches: number;
      committedEventIds: string[];
      alreadyPresentEventIds?: string[];
      failedBatchIndex: number;
      failedEventIds: string[];
      cause?: unknown;
    }
  ) {
    super(message, details.cause);
    this.name = 'PartialBatchWriteError';
    this.committedBatches = details.committedBatches;
    this.committedEventIds = details.committedEventIds;
    this.alreadyPresentEventIds = details.alreadyPresentEventIds || [];
    this.failedBatchIndex = details.failedBatchIndex;
    this.failedEventIds = details.failedEventIds;
  }
}

export class CheckpointVersionConflictError extends FirestoreError {
  public readonly checkpointId: string;
  public readonly expectedVersion: number;
  public readonly actualVersion: number;

  constructor(
    checkpointId: string,
    expectedVersion: number,
    actualVersion: number,
    cause?: unknown
  ) {
    super(
      `Checkpoint version conflict for "${checkpointId}": expected version ${expectedVersion}, but found version ${actualVersion}.`,
      cause
    );
    this.name = 'CheckpointVersionConflictError';
    this.checkpointId = checkpointId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export class CheckpointNotFoundError extends FirestoreError {
  public readonly checkpointId: string;
  constructor(checkpointId: string, cause?: unknown) {
    super(`Checkpoint not found for "${checkpointId}".`, cause);
    this.name = 'CheckpointNotFoundError';
    this.checkpointId = checkpointId;
  }
}

export class InvalidTimestampError extends FirestoreError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'InvalidTimestampError';
  }
}

export class InvalidMetadataError extends FirestoreError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'InvalidMetadataError';
  }
}

export class LeaseFencingError extends FirestoreError {
  public readonly checkpointId: string;
  constructor(checkpointId: string, message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'LeaseFencingError';
    this.checkpointId = checkpointId;
  }
}

// =========================================
// DOCUMENT SCHEMAS
// =========================================

/**
 * Entity keys extracted from event arguments for cross-referencing
 */
export interface EventEntityKeys {
  medicineId?: string;
  gtin?: string;
  serialNumber?: string;
  mfrBatchKey?: string;
  globalBatchKey?: string;
  participant?: string;
}

/**
 * Approved canonical schema for `blockchain_events/{eventId}`
 */
export interface FirestoreBlockchainEvent {
  eventId: string;             // Canonical format: {chainId}_{contractAddress}_{txHash}_{logIndex}
  chainId: number;             // EVM Chain ID
  contractAddress: string;     // Normalized lowercase contract address
  eventName: string;           // One of the 19 MediTrace domain events
  blockNumber: number;         // Safe integer block height
  blockHash: string;           // 32-byte lowercase hex block hash
  transactionHash: string;     // 32-byte lowercase hex transaction hash
  transactionIndex: number;    // Non-negative safe integer tx index in block
  logIndex: number;            // Non-negative safe integer log index in block
  timestamp: Timestamp;        // Block timestamp converted to Firestore Timestamp
  indexedAt: Timestamp;        // Wall-clock ingestion timestamp
  args: Record<string, unknown>;          // Decoded event arguments with exact decimal uint256 strings
  indexedParams: Record<string, unknown>; // Indexed event parameters
  nonIndexedParams: Record<string, unknown>; // Non-indexed event parameters
  entityKeys: string[];        // Associated entity identifiers from event
  canonical: boolean;          // true = canonical log; false = marked as orphaned
}

/**
 * Ingestion progress checkpoint status
 */
export type CheckpointStatus = 'SYNCED' | 'INGESTING' | 'RECOVERING' | 'HALTED';

/**
 * Approved schema for `indexer_checkpoints/{chainId}_{contractAddress}`
 */
export interface IndexerCheckpoint {
  chainId: number;
  contractAddress: string;
  lastIndexedBlock: number;
  lastIndexedBlockHash: string;
  lastFinalizedBlock: number;
  checkpointTimestamp: Timestamp;
  status: CheckpointStatus;
  activeRecoveryJobId: string | null;
  consecutiveRpcErrors: number;
  version: number;             // Monotonically increasing counter for OCC
  updatedAt: Timestamp;
  // Optional Step 6 cold-start anchor & lease fencing metadata
  hasIndexedBlocks?: boolean;
  coldStartBlock?: number | null;
  leaseOwnerId?: string | null;
  leaseExpiresAt?: Timestamp | null;
}

/**
 * Optional transaction-level lease fencing token for Step 6 ingestion writers.
 * Note: Enforces unexpired lease at read and synchronous pre-write boundaries inside
 * Firestore transactions; bounded clock skew and post-callback commit latency remain
 * operational assumptions guarded by safetyMarginMs.
 */
export interface LeaseFencingToken {
  checkpointId: string;
  expectedVersion: number;
  leaseOwnerId: string;
  safetyMarginMs?: number;
  nowMs?: () => number;
}

export interface SaveEventsOptions {
  leaseFencing?: LeaseFencingToken;
}

export interface UpdateCheckpointOptions {
  leaseFencing?: LeaseFencingToken;
}

// =========================================
// STEP 7 INDEXED BLOCKS & RECOVERY SCHEMAS
// =========================================

export interface IndexedBlockInput {
  number: number;
  hash: string;
  parentHash: string;
  timestamp: number;
}

export interface IndexedBlockRecord {
  id: string;
  chainId: number;
  contractAddress: string;
  blockNumber: number;
  blockHash: string;
  parentHash: string;
  timestamp: Timestamp;
  recordedAt: Timestamp;
}

export interface DeterministicOrderCursor {
  blockNumber: number;
  transactionIndex: number;
  logIndex: number;
  eventId: string;
}

export type RecoveryPhase =
  | 'PLANNING'
  | 'ORPHANING_EVENTS'
  | 'DISCOVERING_WORK'
  | 'STAGING_ENTITIES'
  | 'COMMITTING_ENTITIES'
  | 'DELETING_ORPHAN_RECEIPTS'
  | 'PROMOTING_CANONICAL'
  | 'COMPLETING'
  | 'COMPLETED'
  | 'HALTED';

export interface RecoveryJobMetadata {
  jobId: string;
  chainId: number;
  contractAddress: string;
  checkpointId: string;
  phase: RecoveryPhase;
  commonAncestorBlock: number;
  commonAncestorHash: string;
  commonAncestorTimestampSec: number;
  targetSafeHead: number;
  restoreColdStart: boolean;
  restoreColdStartBlock: number | null;
  orphanEventsCursor: DeterministicOrderCursor | null;
  discoveryReceiptCursor: DeterministicOrderCursor | null;
  discoveryUnreceiptedCursor: DeterministicOrderCursor | null;
  orphanReceiptsDeleteCursor: DeterministicOrderCursor | null;
  promoteCursor: DeterministicOrderCursor | null;
  totalWorkItems: number;
  completedWorkItems: number;
  leaseOwnerId: string | null;
  leaseExpiresAt: Timestamp | null;
  errorDetail: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export type RecoveryWorkItemKind = 'REBUILD_ENTITY' | 'DELETE_IMMUTABLE_ENTITY';
export type RecoveryWorkItemStatus = 'PENDING' | 'STAGED' | 'COMPLETED';

export interface RecoveryWorkItem {
  workItemId: string;
  kind: RecoveryWorkItemKind;
  targetCollection: string;
  targetDocId: string;
  targetPath: string;
  status: RecoveryWorkItemStatus;
  updatedAt: Timestamp;
}

export interface EntityStageDocument {
  stageId: string;
  targetCollection: string;
  targetDocId: string;
  targetPath: string;
  receiptCursor: DeterministicOrderCursor | null;
  baseUnitSnapshot: Record<string, unknown> | null;
  workingState: Record<string, unknown> | null;
  unitCountAcc: number;
  defectReportCountAcc: number;
  hasAnySurvivingEvent: boolean;
  stagingComplete: boolean;
  updatedAt: Timestamp;
}

export interface RecoveryFencingToken {
  checkpointId: string;
  jobId: string;
  expectedVersion: number;
  leaseOwnerId: string;
  safetyMarginMs?: number;
  nowMs?: () => number;
}

export interface RecoveryPromoteCandidate {
  decoded: DecodedEvent;
  rawTopics: readonly string[];
  rawData: string;
  verifiedBlockHash: string;
  blockTimestampSeconds: number;
}

// =========================================
// SERVICE INTERFACES
// =========================================

export interface BatchWriteResult {
  totalEvents: number;
  committedBatches: number;
  eventIds: string[];
}

export interface FirestoreServiceConfig {
  firebaseProjectId?: string;
  serviceAccountPath?: string;
}

export interface FirestoreService {
  isInitialized(): boolean;
  getFirestore(): FirebaseFirestore.Firestore;
  saveEvents(
    events: DecodedEvent[],
    blockTimestampSeconds: number | bigint | string,
    options?: SaveEventsOptions
  ): Promise<BatchWriteResult>;
  getCheckpoint(chainId: number, contractAddress: string): Promise<IndexerCheckpoint | null>;
  createCheckpoint(
    checkpoint: Omit<IndexerCheckpoint, 'version' | 'updatedAt'>
  ): Promise<IndexerCheckpoint>;
  updateCheckpoint(
    checkpoint: Omit<IndexerCheckpoint, 'updatedAt'>,
    expectedVersion: number,
    options?: UpdateCheckpointOptions
  ): Promise<IndexerCheckpoint>;
  saveIndexedBlocks(
    chainId: number,
    contractAddress: string,
    blocks: IndexedBlockInput[],
    options?: SaveEventsOptions
  ): Promise<number>;
  getIndexedBlock(
    chainId: number,
    contractAddress: string,
    blockNumber: number
  ): Promise<IndexedBlockRecord | null>;
  getEarliestIndexedBlock(
    chainId: number,
    contractAddress: string
  ): Promise<IndexedBlockRecord | null>;
  pruneIndexedBlocksBelow(
    chainId: number,
    contractAddress: string,
    minBlockToKeep: number,
    options?: SaveEventsOptions,
    limit?: number
  ): Promise<number>;
  deleteIndexedBlocksAbove(
    chainId: number,
    contractAddress: string,
    afterBlock: number,
    recoveryFencing: RecoveryFencingToken,
    limit?: number
  ): Promise<number>;
  promoteEventsForRecovery(
    candidates: RecoveryPromoteCandidate[],
    recoveryFencing: RecoveryFencingToken
  ): Promise<{ promotedCount: number; alreadyCanonicalCount: number }>;
}
