/**
 * MediTrace Phase 3C — Step 7: Resumable Reorganization Recovery Types & Errors
 */

import type { IndexerConfig } from '../config/index.js';
import type { DecodedEvent } from '../events/index.js';
import type {
  DeterministicOrderCursor,
  FirestoreService,
  IndexerCheckpoint,
  RecoveryPhase
} from '../firestore/index.js';
import type { BlockEventGroup, VerifiedBlockHeader } from '../indexing/index.js';
import type { RpcClient } from '../rpc/index.js';

export const DISCOVERY_PAGE_SIZE = 30;
export const STAGING_RECEIPT_PAGE_SIZE = 100;
export const MAX_ATOMIC_SWAP_ENTITIES = 60;
export const ORPHAN_EVENT_PAGE_SIZE = 100;
export const DELETE_RECEIPT_PAGE_SIZE = 100;
export const PROMOTE_PAGE_SIZE = 80;

export const DEFAULT_RECOVERY_LEASE_DURATION_MS = 60_000;
export const DEFAULT_RECOVERY_RENEW_LEAD_MS = 20_000;
export const DEFAULT_RECOVERY_SAFETY_MARGIN_MS = 10_000;

/**
 * Legacy status shape preserved for zero-argument scaffold compatibility.
 */
export interface RecoveryJobState {
  reorgRecoveryInProgress: boolean;
}

export class RecoveryError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'RecoveryError';
    if (cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: cause,
        enumerable: false,
        configurable: true,
        writable: true
      });
    }
  }
}

export class DeepReorgError extends RecoveryError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'DeepReorgError';
  }
}

export class StaleRecoveryLeaseError extends RecoveryError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'StaleRecoveryLeaseError';
  }
}

export class RecoveryLeaseLostError extends RecoveryError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'RecoveryLeaseLostError';
  }
}

export class RecoveryChainInconsistencyError extends RecoveryError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'RecoveryChainInconsistencyError';
  }
}

export class RecoveryCorruptionError extends RecoveryError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'RecoveryCorruptionError';
  }
}

export interface RecoveryLeaseHandle {
  jobId: string;
  workerId: string;
  checkpointVersion: number;
  leaseExpiresAtMs: number;
  checkpoint: IndexerCheckpoint;
}

export interface ReplacementPromotionCandidate {
  decoded: DecodedEvent;
  rawTopics: readonly string[];
  rawData: string;
  verifiedBlockHash: string;
  blockTimestampSeconds: number;
}

export interface ReplacementPlan {
  commonAncestorBlock: number;
  commonAncestorHash: string;
  commonAncestorTimestamp: number;
  safeHeadBlock: number;
  coldStartPreRange: boolean;
  preservedColdStartBlock: number | null;
  headers: Map<number, VerifiedBlockHeader>;
  decodedEvents: DecodedEvent[];
  blockGroups: BlockEventGroup[];
  promotionCandidates: ReplacementPromotionCandidate[];
}

export interface EntityStageResult {
  entityKey: string;
  exists: boolean;
  collection: string;
  docId: string;
  data: Record<string, unknown> | null;
  lastAppliedOrder: DeterministicOrderCursor | null;
  sourceReceiptCount: number;
}

export interface RecoveryHooks {
  afterPhaseTransition?: (phase: RecoveryPhase, jobId: string) => Promise<void> | void;
  beforeOrphanEventsPage?: (pageIndex: number) => Promise<void> | void;
  beforeDiscoveryPage?: (pageIndex: number) => Promise<void> | void;
  beforeStageEntity?: (entityKey: string) => Promise<void> | void;
  beforeCommitSwapBatch?: (batchIndex: number, entityKeys: string[]) => Promise<void> | void;
  beforeDeleteReceiptsPage?: (pageIndex: number) => Promise<void> | void;
  beforePromotePage?: (pageIndex: number) => Promise<void> | void;
  beforeCompletingCommit?: (jobId: string) => Promise<void> | void;
}

export interface RecoveryManagerDeps {
  config: IndexerConfig;
  rpcClient: RpcClient;
  firestoreService: FirestoreService;
  startBlock?: number;
  workerId?: string;
  leaseDurationMs?: number;
  renewLeadMs?: number;
  safetyMarginMs?: number;
  headerConcurrency?: number;
  nowMs?: () => number;
  hooks?: RecoveryHooks;
}

export interface RecoveryResult {
  status: 'NO_RECOVERY_NEEDED' | 'RECOVERED';
  jobId?: string;
  commonAncestorBlock?: number;
  safeHeadBlock?: number;
  orphanedEventsCount: number;
  rebuiltEntitiesCount: number;
  deletedOrphanReceiptsCount: number;
  promotedEventsCount: number;
  checkpoint: IndexerCheckpoint | null;
}

export interface RecoveryManager extends RecoveryJobState {
  readonly reorgRecoveryInProgress: boolean;
  recoverIfNeeded(): Promise<RecoveryResult>;
  executeRecovery(reason?: string): Promise<RecoveryResult>;
}
