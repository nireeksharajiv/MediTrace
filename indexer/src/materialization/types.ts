/**
 * MediTrace Phase 3C — Step 5: Materialized State Schemas & Service Interfaces
 */

import type { Timestamp } from 'firebase-admin/firestore';
import type { MediTraceEventName } from '../contracts/index.js';
import type { DecodedEvent } from '../events/index.js';
import type { LeaseFencingToken } from '../firestore/index.js';
import type { RpcClient } from '../rpc/index.js';

// =========================================
// COLLECTION CONSTANTS
// =========================================

export const COLLECTION_MATERIALIZED_EVENT_RECEIPTS = 'materialized_event_receipts';
export const COLLECTION_MEDICINE_UNITS = 'medicine_units';
export const COLLECTION_BATCHES = 'batches';
export const COLLECTION_PARTICIPANTS = 'participants';
export const COLLECTION_DEFECT_REPORTS = 'defect_reports';
export const COLLECTION_TRANSFER_AUTHORIZATIONS = 'transfer_authorizations';

// =========================================
// ORDERING & RECEIPT TYPES
// =========================================

export interface AppliedOrder {
  blockNumber: number;
  transactionIndex: number;
  logIndex: number;
  eventId: string;
}

export type OrderComparison = -1 | 0 | 1;

export interface ReceiptAuditPayload {
  manufacturer?: string;
  distributor?: string;
  nonce?: string;
  medicineId?: string;
  mfrBatchKey?: string;
  globalBatchKey?: string;
  participant?: string;
}

export interface MaterializedEventReceipt {
  eventId: string;
  eventName: MediTraceEventName;
  chainId: number;
  contractAddress: string;
  blockHash: string;
  blockNumber: number;
  transactionHash: string;
  transactionIndex: number;
  logIndex: number;
  appliedOrder: AppliedOrder;
  affectedCollections: string[];
  affectedDocumentIds: string[];
  auditPayload?: ReceiptAuditPayload;
  materializedAt: Timestamp;
}

// =========================================
// MATERIALIZED COLLECTION SCHEMAS
// =========================================

export type MedicineLifecycleStatus = 'Registered' | 'Dispatched' | 'Received';

export interface IntakeSafetyHoldTelemetry {
  occurredUnderHold: boolean;
  holdStatusAtIntake: 'QUARANTINED' | 'RECALLED';
  holdReasonAtIntake: string;
  recordedAt: Timestamp;
  intakeEventId: string;
}

export interface MedicineUnitDocument {
  // 1. Canonical Identity
  medicineId: string;
  gtin: string;
  serialNumber: string;

  // 2. Registration & Manufacturer Metadata
  registeredBy: string;
  registeredAt: Timestamp;
  registeredAtOrder: AppliedOrder;

  // 3. Batch Linkage & Expiry
  batchNumber: string;
  expiryDate: string;
  expiryTimestamp: number;
  mfrBatchKey: string;
  globalBatchKey: string;

  // 4. Supply Chain Lifecycle Status
  status: MedicineLifecycleStatus;
  dispatchedTo: string | null;
  dispatchedAt: Timestamp | null;
  dispatchedAtOrder: AppliedOrder | null;
  receivedBy: string | null;
  receivedAt: Timestamp | null;
  receivedAtOrder: AppliedOrder | null;

  // 5. Active Unit-Level Safety Restrictions
  isQuarantined: boolean;
  quarantineReason: string | null;
  quarantinedBy: string | null;
  quarantinedAt: Timestamp | null;
  quarantineLiftReason: string | null;
  quarantineLiftedAt: Timestamp | null;
  isRecalled: boolean;
  recallReason: string | null;
  recalledBy: string | null;
  recalledAt: Timestamp | null;

  // 6. Historical Intake Safety Telemetry
  intakeSafetyHold: IntakeSafetyHoldTelemetry | null;

  // 7. Event Ordering & Ingestion Metadata
  lastAppliedOrder: AppliedOrder;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export type BatchType = 'MANUFACTURER' | 'GLOBAL';
export type BatchSafetyStatus = 'NORMAL' | 'QUARANTINED' | 'RECALLED';

export interface BatchDocument {
  batchKey: string;
  batchType: BatchType;
  gtin: string;
  batchNumber: string;
  manufacturer: string | null;
  isQuarantined: boolean;
  quarantineReason: string | null;
  quarantineLiftReason: string | null;
  isRecalled: boolean;
  recallReason: string | null;
  safetyStatus: BatchSafetyStatus;
  unitCount: number;
  defectReportCount: number;
  lastAppliedOrder: AppliedOrder;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export type ParticipantRole = 'MANUFACTURER' | 'DISTRIBUTOR';

export interface ParticipantDocument {
  address: string;
  isManufacturer: boolean;
  isDistributor: boolean;
  roles: ParticipantRole[];
  manufacturerAuthorizedOrder: AppliedOrder | null;
  manufacturerRevokedOrder: AppliedOrder | null;
  distributorAuthorizedOrder: AppliedOrder | null;
  distributorRevokedOrder: AppliedOrder | null;
  lastAppliedOrder: AppliedOrder;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface DefectReportDocument {
  defectId: string;
  mfrBatchKey: string;
  reporter: string;
  gtin: string;
  batchNumber: string;
  reason: string;
  evidenceURI: string;
  reportedAt: Timestamp;
  appliedOrder: AppliedOrder;
}

export interface TransferAuthorizationDocument {
  authorizationKey: string;
  manufacturer: string;
  distributor: string;
  nonce: string;
  eventId: string;
  blockHash: string;
  blockNumber: number;
  transactionHash: string;
  transactionIndex: number;
  logIndex: number;
  appliedOrder: AppliedOrder;
  usedAt: Timestamp;
}

// =========================================
// EFFECTIVE SAFETY RESOLUTION TYPES
// =========================================

export type EffectiveSafetyStatus = 'NORMAL' | 'QUARANTINED' | 'RECALLED' | 'EXPIRED';

export interface EffectiveSafetyResult {
  status: EffectiveSafetyStatus;
  isSafe: boolean;
  reason: string;
}

// =========================================
// MATERIALIZATION ENGINE INTERFACES
// =========================================

export interface ValidatedMedicineRegistrationData {
  gtin: string;
  serialNumber: string;
  batchNumber: string;
  expiryDate: string;
  expiryTimestamp: number;
  registeredBy: string;
  registeredAt: number;
  mfrBatchKey: string;
  globalBatchKey: string;
}

export interface MaterializeResult {
  status: 'MATERIALIZED' | 'ALREADY_MATERIALIZED';
  eventId: string;
  eventName: MediTraceEventName;
  receipt: MaterializedEventReceipt;
}

export interface MaterializationEngineDeps {
  db: FirebaseFirestore.Firestore;
  rpcClient?: RpcClient;
  contractAddress: string;
  chainId: number;
}

export interface MaterializeEventOptions {
  leaseFencing?: LeaseFencingToken;
}

export interface StateMaterializationEngine {
  materializeEvent(
    event: DecodedEvent,
    blockTimestampSeconds: number | bigint | string,
    options?: MaterializeEventOptions
  ): Promise<MaterializeResult>;
}
