/**
 * MediTrace Phase 3C — Step 6: Block Scanning & Ingestion Orchestration Types
 */

import type { IndexerConfig } from '../config/index.js';
import type { DecodedEvent } from '../events/index.js';
import type { FirestoreService, IndexerCheckpoint } from '../firestore/index.js';
import type { StateMaterializationEngine } from '../materialization/index.js';
import { sanitizeErrorMessage, type RpcClient } from '../rpc/index.js';

export interface IndexerState {
  isRunning: boolean;
  lastProcessedBlock: number;
}

export class IngestionError extends Error {
  declare public readonly cause?: unknown;
  public readonly isRetryable: boolean = false;

  constructor(message: string, cause?: unknown) {
    super(sanitizeErrorMessage(message));
    this.name = 'IngestionError';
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

export class ReorgDetectedError extends IngestionError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'ReorgDetectedError';
  }
}

export class RecoveryRequiredError extends IngestionError {
  constructor(message = 'Indexer checkpoint requires reorganization recovery before ingestion can resume.', cause?: unknown) {
    super(message, cause);
    this.name = 'RecoveryRequiredError';
  }
}

export class IndexerHaltedError extends IngestionError {
  constructor(message = 'Indexer checkpoint is HALTED and requires operator inspection.', cause?: unknown) {
    super(message, cause);
    this.name = 'IndexerHaltedError';
  }
}

export class ConcurrentIngestionError extends IngestionError {
  constructor(message = 'Another active indexer worker owns the ingestion lease.', cause?: unknown) {
    super(message, cause);
    this.name = 'ConcurrentIngestionError';
  }
}

export class LeaseLostError extends IngestionError {
  constructor(message = 'Ingestion lease ownership expired or was superseded.', cause?: unknown) {
    super(message, cause);
    this.name = 'LeaseLostError';
  }
}

export class ProviderRangeLimitError extends IngestionError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'ProviderRangeLimitError';
  }
}

export class MalformedRpcResponseError extends IngestionError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'MalformedRpcResponseError';
  }
}

export class UnsupportedFinalityModeError extends IngestionError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'UnsupportedFinalityModeError';
  }
}

export class MalformedCheckpointError extends IngestionError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'MalformedCheckpointError';
  }
}

export interface VerifiedBlockHeader {
  number: number;
  hash: string;
  parentHash: string;
  timestamp: number;
}

export interface BlockEventGroup {
  blockNumber: number;
  blockHash: string;
  timestamp: number;
  events: DecodedEvent[];
}

export interface ScanRangeResult {
  fromBlock: number;
  toBlock: number;
  fetchedLogCount: number;
  decodedEventCount: number;
  ignoredUnsupportedCount: number;
  materializedCount: number;
  alreadyMaterializedCount: number;
  lastBlockHash: string;
}

export interface SyncCycleResult {
  status: 'SYNCED' | 'IDLE' | 'NO_SAFE_BLOCKS';
  safeHeadBlock: number;
  previousIndexedBlock: number | null;
  newIndexedBlock: number | null;
  rangesProcessed: ScanRangeResult[];
  checkpoint: IndexerCheckpoint | null;
}

export interface OrchestratorLifecycleHooks {
  afterPreLeaseAnchorCheck?: () => Promise<void> | void;
  beforeChunkScan?: (fromBlock: number, toBlock: number) => Promise<void> | void;
  afterChunkValidationBeforeWrites?: (fromBlock: number, toBlock: number) => Promise<void> | void;
  beforeSaveEvents?: (blockNumber: number, events: DecodedEvent[]) => Promise<void> | void;
  beforeMaterializeEvent?: (event: DecodedEvent) => Promise<void> | void;
  beforeCommitRangeProgress?: (fromBlock: number, toBlock: number) => Promise<void> | void;
}

export interface IngestionOrchestratorDeps {
  config: IndexerConfig;
  rpcClient: RpcClient;
  firestoreService: FirestoreService;
  materializationEngine: StateMaterializationEngine;
  startBlock?: number;
  leaseDurationMs?: number;
  renewLeadMs?: number;
  safetyMarginMs?: number;
  headerFetchConcurrency?: number;
  workerId?: string;
  nowMs?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  hooks?: OrchestratorLifecycleHooks;
  /**
   * Optional idempotent projection into derived read models (for example
   * medicine_lookup), run after each event is materialized.
   */
  projectReadModel?: (event: DecodedEvent) => Promise<void>;
}

export interface EventIndexerOrchestrator extends IndexerState {
  validateStartup(): Promise<void>;
  runCycle(): Promise<SyncCycleResult>;
  start(): Promise<void>;
  stop(): Promise<void>;
}
