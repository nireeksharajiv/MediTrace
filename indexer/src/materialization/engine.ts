/**
 * MediTrace Phase 3C — Step 5: State Materialization Engine
 *
 * Pure forward atomic Firestore state materializer across all 19 MediTrace domain events.
 * Guarantees:
 * - Strict read-before-write atomic transactions (<= 4 reads, <= 4 writes per transaction)
 * - All RPC queries strictly outside transaction callbacks
 * - Receipt-first idempotency with deep integrity verification across all 5 collections
 * - Three-way sequence ordering and immutable replay protection
 * - Zero writes on any validation, identity, or ordering failure
 * - Sanitized errors preventing credential or secret leakage
 */

import { ethers } from 'ethers';
import type { Timestamp } from 'firebase-admin/firestore';
import { MEDITRACE_EVENT_NAMES, type MediTraceEventName } from '../contracts/index.js';
import { computeEventId, type DecodedEvent } from '../events/index.js';
import {
  assertPreWriteLeaseUnexpired,
  COLLECTION_INDEXER_CHECKPOINTS,
  evaluateCheckpointFencingInTx,
  LeaseFencingError,
  MAX_SAFE_EPOCH_SECONDS,
  validateAndConvertTimestamp,
  validateLeaseFencingToken,
  type LeaseFencingToken,
  type VerifiedLeaseWindow
} from '../firestore/index.js';
import {
  BatchIdentityMismatchError,
  CalldataVerificationError,
  ConflictingEntityIdentityError,
  ConflictingEventOrderError,
  ConflictingNonceError,
  DistributorMismatchError,
  EntityNotFoundError,
  EventTimestampMismatchError,
  InconsistentMaterializationStateError,
  InconsistentPersistedStateError,
  InvalidLifecycleTransitionError,
  MaterializationError,
  MaterializationReceiptIntegrityError,
  StaleEventError,
  StaleLeaseFencingError
} from './errors.js';
import {
  preFetchAndValidateRegistration,
  verifyDefectReportedCalldata
} from './rpcFallback.js';
import {
  COLLECTION_BATCHES,
  COLLECTION_DEFECT_REPORTS,
  COLLECTION_MATERIALIZED_EVENT_RECEIPTS,
  COLLECTION_MEDICINE_UNITS,
  COLLECTION_PARTICIPANTS,
  COLLECTION_TRANSFER_AUTHORIZATIONS,
  type AppliedOrder,
  type BatchDocument,
  type BatchSafetyStatus,
  type DefectReportDocument,
  type MaterializationEngineDeps,
  type MaterializeEventOptions,
  type MaterializedEventReceipt,
  type MaterializeResult,
  type MedicineUnitDocument,
  type ParticipantDocument,
  type ReceiptAuditPayload,
  type StateMaterializationEngine,
  type TransferAuthorizationDocument,
  type ValidatedMedicineRegistrationData
} from './types.js';
import {
  buildAppliedOrderFromEvent,
  compareEventOrders,
  deriveExpectedParticipantRoles,
  deriveGlobalBatchKey,
  deriveMedicineId,
  deriveMfrBatchKey,
  getExpectedCollectionsForEvent,
  globalBatchDocId,
  HEX_40_REGEX,
  HEX_64_REGEX,
  mfrBatchDocId,
  parseAndValidateCanonicalEventId,
  participantDocId,
  transferAuthorizationDocId,
  UNSIGNED_INT_REGEX,
  validateBatchDocument,
  validateBatchIdentityOnUpdate,
  validateDefectReportDocument,
  validateFirestoreTimestamp,
  validateIntakeHoldStatus,
  validateMaterializedReceipt,
  validateMedicineUnitDocument,
  validateParticipantDocument,
  validateTransferAuthorizationDocument
} from './validators.js';

function assertAddress(val: unknown, label: string): string {
  if (typeof val !== 'string' || !HEX_40_REGEX.test(val) || !ethers.isAddress(val)) {
    throw new MaterializationError(`Invalid ${label}: expected 20-byte Ethereum address`);
  }
  return val.toLowerCase();
}

function assertBytes32(val: unknown, label: string): string {
  if (typeof val !== 'string' || !HEX_64_REGEX.test(val)) {
    throw new MaterializationError(`Invalid ${label}: expected 32-byte hex string`);
  }
  return val.toLowerCase();
}

function assertNonEmptyString(val: unknown, label: string): string {
  if (typeof val !== 'string' || val.length === 0) {
    throw new MaterializationError(`Invalid ${label}: expected non-empty string`);
  }
  return val;
}

function assertExplicitEventTimestampMatchesBlock(
  rawEventTs: unknown,
  blockTimestampSec: number,
  eventId: string
): void {
  if (typeof rawEventTs !== 'string' || !UNSIGNED_INT_REGEX.test(rawEventTs)) {
    throw new EventTimestampMismatchError(
      `Event "${eventId}" contains invalid uint256 timestamp format`
    );
  }
  const eventTs = Number(rawEventTs);
  if (
    !Number.isSafeInteger(eventTs) ||
    eventTs < 0 ||
    eventTs > MAX_SAFE_EPOCH_SECONDS ||
    eventTs !== blockTimestampSec
  ) {
    throw new EventTimestampMismatchError(
      `Event "${eventId}" timestamp does not match canonical block timestamp`
    );
  }
}

function computeBatchSafetyStatus(isRecalled: boolean, isQuarantined: boolean): BatchSafetyStatus {
  if (isRecalled) return 'RECALLED';
  if (isQuarantined) return 'QUARANTINED';
  return 'NORMAL';
}

function buildReceipt(
  event: DecodedEvent,
  eventOrder: AppliedOrder,
  affectedCollections: string[],
  affectedDocumentIds: string[],
  materializedAt: Timestamp,
  auditPayload?: ReceiptAuditPayload
): MaterializedEventReceipt {
  const receipt: MaterializedEventReceipt = {
    eventId: event.eventId,
    eventName: event.eventName,
    chainId: event.chainId,
    contractAddress: event.contractAddress.toLowerCase(),
    blockHash: event.blockHash.toLowerCase(),
    blockNumber: event.blockNumber,
    transactionHash: event.transactionHash.toLowerCase(),
    transactionIndex: event.transactionIndex,
    logIndex: event.logIndex,
    appliedOrder: eventOrder,
    affectedCollections,
    affectedDocumentIds,
    materializedAt
  };
  if (auditPayload !== undefined) {
    receipt.auditPayload = auditPayload;
  }
  return receipt;
}

/**
 * Verifies complete structural & canonical receipt fields for MedicineRegistered
 * before checking dependent unit existence, preventing missing-unit errors from masking
 * corrupted receipts on the no-prefetch replay path.
 */
function assertRegistrationReceiptStructureBeforeUnit(
  data: unknown,
  event: DecodedEvent<'MedicineRegistered'>,
  eventOrder: AppliedOrder,
  expectedMedicineId: string
): void {
  const eventId = event.eventId;
  if (!data || typeof data !== 'object') {
    throw new MaterializationReceiptIntegrityError(eventId, 'document');
  }
  const r = data as Record<string, unknown>;
  if (r.eventId !== event.eventId) {
    throw new MaterializationReceiptIntegrityError(eventId, 'eventId');
  }
  if (r.eventName !== event.eventName) {
    throw new MaterializationReceiptIntegrityError(eventId, 'eventName');
  }
  if (r.chainId !== event.chainId) {
    throw new MaterializationReceiptIntegrityError(eventId, 'chainId');
  }
  if (
    typeof r.contractAddress !== 'string' ||
    r.contractAddress.toLowerCase() !== event.contractAddress.toLowerCase()
  ) {
    throw new MaterializationReceiptIntegrityError(eventId, 'contractAddress');
  }
  if (
    typeof r.blockHash !== 'string' ||
    r.blockHash.toLowerCase() !== event.blockHash.toLowerCase()
  ) {
    throw new MaterializationReceiptIntegrityError(eventId, 'blockHash');
  }
  if (r.blockNumber !== event.blockNumber) {
    throw new MaterializationReceiptIntegrityError(eventId, 'blockNumber');
  }
  if (
    typeof r.transactionHash !== 'string' ||
    r.transactionHash.toLowerCase() !== event.transactionHash.toLowerCase()
  ) {
    throw new MaterializationReceiptIntegrityError(eventId, 'transactionHash');
  }
  if (r.transactionIndex !== event.transactionIndex) {
    throw new MaterializationReceiptIntegrityError(eventId, 'transactionIndex');
  }
  if (r.logIndex !== event.logIndex) {
    throw new MaterializationReceiptIntegrityError(eventId, 'logIndex');
  }
  try {
    if (compareEventOrders(r.appliedOrder as AppliedOrder, eventOrder) !== 0) {
      throw new MaterializationReceiptIntegrityError(eventId, 'appliedOrder');
    }
  } catch (err) {
    if (err instanceof MaterializationReceiptIntegrityError) throw err;
    throw new MaterializationReceiptIntegrityError(eventId, 'appliedOrder', err);
  }
  try {
    validateFirestoreTimestamp(r.materializedAt, 'materializedAt', 'Receipt');
  } catch (err) {
    throw new MaterializationReceiptIntegrityError(eventId, 'materializedAt', err);
  }

  // Validate affectedCollections exact set equality
  const expectedCols = [COLLECTION_MEDICINE_UNITS, COLLECTION_BATCHES];
  if (
    !Array.isArray(r.affectedCollections) ||
    r.affectedCollections.length !== 2 ||
    new Set(r.affectedCollections).size !== 2 ||
    !expectedCols.every((c) => (r.affectedCollections as unknown[]).includes(c))
  ) {
    throw new MaterializationReceiptIntegrityError(eventId, 'affectedCollections');
  }

  // Validate auditPayload structure & key set
  if (!r.auditPayload || typeof r.auditPayload !== 'object' || Array.isArray(r.auditPayload)) {
    throw new MaterializationReceiptIntegrityError(eventId, 'auditPayload');
  }
  const ap = r.auditPayload as Record<string, unknown>;
  const apKeys = Object.keys(ap);
  if (
    apKeys.length !== 3 ||
    typeof ap.medicineId !== 'string' ||
    ap.medicineId.toLowerCase() !== expectedMedicineId ||
    typeof ap.mfrBatchKey !== 'string' ||
    !HEX_64_REGEX.test(ap.mfrBatchKey) ||
    typeof ap.globalBatchKey !== 'string' ||
    !HEX_64_REGEX.test(ap.globalBatchKey)
  ) {
    throw new MaterializationReceiptIntegrityError(eventId, 'auditPayload');
  }

  // Validate affectedDocumentIds exact expected structure
  const expectedFromPayload = [
    `${COLLECTION_MEDICINE_UNITS}/${expectedMedicineId}`,
    `${COLLECTION_BATCHES}/${mfrBatchDocId(ap.mfrBatchKey)}`,
    `${COLLECTION_BATCHES}/${globalBatchDocId(ap.globalBatchKey)}`
  ];
  if (
    !Array.isArray(r.affectedDocumentIds) ||
    r.affectedDocumentIds.length !== 3 ||
    new Set(r.affectedDocumentIds).size !== 3 ||
    !expectedFromPayload.every((p) => (r.affectedDocumentIds as unknown[]).includes(p))
  ) {
    throw new MaterializationReceiptIntegrityError(eventId, 'affectedDocumentIds');
  }
}

function validateEngineLeaseWindow(
  cpSnap: FirebaseFirestore.DocumentSnapshot | undefined,
  fencing: LeaseFencingToken | undefined,
  extraSnaps: Array<{ readTime?: unknown }>
): VerifiedLeaseWindow | undefined {
  if (!fencing) return undefined;
  if (!cpSnap) {
    throw new StaleLeaseFencingError('Checkpoint snapshot missing for fenced materialization');
  }
  try {
    return evaluateCheckpointFencingInTx(cpSnap, fencing, extraSnaps);
  } catch (err) {
    if (err instanceof LeaseFencingError) {
      throw new StaleLeaseFencingError(err.message, err);
    }
    throw err;
  }
}

function assertEnginePreWriteLease(window: VerifiedLeaseWindow | undefined): void {
  if (!window) return;
  try {
    assertPreWriteLeaseUnexpired(window);
  } catch (err) {
    if (err instanceof LeaseFencingError) {
      throw new StaleLeaseFencingError(err.message, err);
    }
    throw err;
  }
}

export async function materializeEvent(
  event: DecodedEvent,
  blockTimestampSeconds: number | bigint | string,
  deps: MaterializationEngineDeps,
  options?: MaterializeEventOptions
): Promise<MaterializeResult> {
  if (options?.leaseFencing !== undefined) {
    validateLeaseFencingToken(options.leaseFencing);
  }
  if (!event || typeof event !== 'object') {
    throw new MaterializationError('DecodedEvent must be a non-null object');
  }
  if (!MEDITRACE_EVENT_NAMES.includes(event.eventName)) {
    throw new MaterializationError(`Unsupported MediTrace event: ${String(event.eventName)}`);
  }
  if (!Number.isSafeInteger(deps.chainId) || deps.chainId <= 0) {
    throw new MaterializationError('Configured chainId must be a positive safe integer');
  }
  const expectedContract = assertAddress(deps.contractAddress, 'configured contractAddress');

  // 1. Validate canonical event identity & chain/contract binding
  const parsedId = parseAndValidateCanonicalEventId(event.eventId, 'event.eventId');
  if (event.chainId !== deps.chainId || parsedId.chainId !== deps.chainId) {
    throw new MaterializationError('Event chainId does not match configured engine chainId');
  }
  if (
    typeof event.contractAddress !== 'string' ||
    event.contractAddress.toLowerCase() !== expectedContract ||
    parsedId.contractAddress !== expectedContract
  ) {
    throw new MaterializationError('Event contractAddress does not match configured contractAddress');
  }

  const recomputedEventId = computeEventId(
    event.chainId,
    event.contractAddress,
    event.blockHash,
    event.transactionHash,
    event.logIndex
  );
  if (recomputedEventId !== event.eventId) {
    throw new MaterializationError('Event metadata disagrees with canonical eventId');
  }

  const eventOrder = buildAppliedOrderFromEvent(event);
  const blockTimestamp = validateAndConvertTimestamp(blockTimestampSeconds);
  const blockTimestampSec = blockTimestamp.seconds;

  const { db, rpcClient } = deps;
  const receiptsCol = db.collection(COLLECTION_MATERIALIZED_EVENT_RECEIPTS);
  const unitsCol = db.collection(COLLECTION_MEDICINE_UNITS);
  const batchesCol = db.collection(COLLECTION_BATCHES);
  const participantsCol = db.collection(COLLECTION_PARTICIPANTS);
  const defectsCol = db.collection(COLLECTION_DEFECT_REPORTS);
  const authsCol = db.collection(COLLECTION_TRANSFER_AUTHORIZATIONS);

  const receiptRef = receiptsCol.doc(event.eventId);
  const fencing = options?.leaseFencing;
  const checkpointRef = fencing
    ? db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(fencing.checkpointId)
    : null;

  // =========================================
  // PRE-TRANSACTION VALIDATION & RPC OUTSIDE TX
  // =========================================

  switch (event.eventName) {
    // -----------------------------------------
    // 1. MEDICINE REGISTERED
    // -----------------------------------------
    case 'MedicineRegistered': {
      const regEvent = event as DecodedEvent<'MedicineRegistered'>;
      const medicineId = assertBytes32(regEvent.args.medicineId, 'args.medicineId');
      const gtin = assertNonEmptyString(regEvent.args.gtin, 'args.gtin');
      const serialNumber = assertNonEmptyString(regEvent.args.serialNumber, 'args.serialNumber');
      const manufacturer = assertAddress(regEvent.args.manufacturer, 'args.manufacturer');

      if (deriveMedicineId(gtin, serialNumber) !== medicineId) {
        throw new ConflictingEntityIdentityError(
          'MedicineRegistered medicineId does not match keccak256(gtin, serialNumber)'
        );
      }

      // Check receipt outside tx to avoid unnecessary RPC calls on duplicate/historical replay
      const receiptPreSnap = await receiptRef.get();
      let prefetched: ValidatedMedicineRegistrationData | undefined;
      if (!receiptPreSnap.exists) {
        prefetched = await preFetchAndValidateRegistration(
          rpcClient,
          expectedContract,
          regEvent,
          blockTimestampSec
        );
      }

      return db.runTransaction(async (tx) => {
        const unitIdPath = `${COLLECTION_MEDICINE_UNITS}/${medicineId}`;
        const unitRef = unitsCol.doc(medicineId);

        if (prefetched) {
          // Case without prior receipt (or concurrent receipt race): read all 4 upfront
          const mfrKey = prefetched.mfrBatchKey;
          const globalKey = prefetched.globalBatchKey;
          const mfrDocId = mfrBatchDocId(mfrKey);
          const globalDocId = globalBatchDocId(globalKey);
          const mfrRef = batchesCol.doc(mfrDocId);
          const globalRef = batchesCol.doc(globalDocId);

          const [receiptSnap, unitSnap, mfrSnap, globalSnap, cpSnap] = await Promise.all([
            tx.get(receiptRef),
            tx.get(unitRef),
            tx.get(mfrRef),
            tx.get(globalRef),
            checkpointRef ? tx.get(checkpointRef) : Promise.resolve(undefined)
          ]);

          const leaseWindow = validateEngineLeaseWindow(cpSnap, fencing, [
            receiptSnap,
            unitSnap,
            mfrSnap,
            globalSnap
          ]);

          const expectedCollections = getExpectedCollectionsForEvent('MedicineRegistered');
          const expectedDocs = [
            unitIdPath,
            `${COLLECTION_BATCHES}/${mfrDocId}`,
            `${COLLECTION_BATCHES}/${globalDocId}`
          ];
          const expectedAudit: ReceiptAuditPayload = {
            medicineId,
            mfrBatchKey: mfrKey,
            globalBatchKey: globalKey
          };

          if (receiptSnap.exists) {
            const receipt = validateMaterializedReceipt(
              receiptSnap.data(),
              regEvent,
              expectedCollections,
              expectedDocs,
              expectedAudit
            );
            if (!unitSnap.exists || !mfrSnap.exists || !globalSnap.exists) {
              throw new InconsistentMaterializationStateError(
                event.eventId,
                'Referenced medicine unit or batch document is missing on replay'
              );
            }
            const unitDoc = validateMedicineUnitDocument(unitSnap.data(), medicineId);
            const mfrDoc = validateBatchIdentityOnUpdate(
              mfrSnap.data(),
              mfrKey,
              'MANUFACTURER',
              gtin,
              prefetched.batchNumber,
              manufacturer
            );
            const globalDoc = validateBatchIdentityOnUpdate(
              globalSnap.data(),
              globalKey,
              'GLOBAL',
              gtin,
              prefetched.batchNumber,
              null
            );

            assertMutableDocReplayOrdering(
              [unitDoc.lastAppliedOrder, mfrDoc.lastAppliedOrder, globalDoc.lastAppliedOrder],
              receipt.appliedOrder,
              receipt.eventId,
              event.eventId
            );
            if (
              compareEventOrders(unitDoc.registeredAtOrder, receipt.appliedOrder) !== 0 ||
              unitDoc.registeredAt.seconds !== blockTimestampSec ||
              mfrDoc.unitCount < 1 ||
              globalDoc.unitCount < 1
            ) {
              throw new InconsistentMaterializationStateError(
                event.eventId,
                'Stored registration metadata or batch counters disagree with MedicineRegistered receipt'
              );
            }
            if (compareEventOrders(unitDoc.lastAppliedOrder, receipt.appliedOrder) === 0) {
              if (unitDoc.status !== 'Registered') {
                throw new InconsistentMaterializationStateError(
                  event.eventId,
                  'Unit status disagrees with MedicineRegistered at identical appliedOrder'
                );
              }
            }

            return {
              status: 'ALREADY_MATERIALIZED',
              eventId: event.eventId,
              eventName: event.eventName,
              receipt
            };
          }

          // Receipt missing: evaluate 6-case reconciliation
          if (unitSnap.exists) {
            const existingUnit = validateMedicineUnitDocument(unitSnap.data(), medicineId);
            if (
              existingUnit.gtin !== gtin ||
              existingUnit.serialNumber !== serialNumber ||
              existingUnit.registeredBy !== manufacturer ||
              existingUnit.batchNumber !== prefetched.batchNumber ||
              existingUnit.expiryDate !== prefetched.expiryDate ||
              existingUnit.mfrBatchKey !== mfrKey ||
              existingUnit.globalBatchKey !== globalKey
            ) {
              throw new ConflictingEntityIdentityError(
                'Existing medicine_units document conflicts with MedicineRegistered identity'
              );
            }
            if (compareEventOrders(eventOrder, existingUnit.lastAppliedOrder) < 0) {
              throw new StaleEventError(
                'MedicineRegistered event is strictly older than stored unit document'
              );
            }
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'Medicine unit already exists without a corresponding materialization receipt'
            );
          }

          // Validate or initialize batches while preserving safety flags
          let nextMfrBatch: BatchDocument;
          if (mfrSnap.exists) {
            const existingMfr = validateBatchIdentityOnUpdate(
              mfrSnap.data(),
              mfrKey,
              'MANUFACTURER',
              gtin,
              prefetched.batchNumber,
              manufacturer
            );
            const cmp = compareEventOrders(eventOrder, existingMfr.lastAppliedOrder);
            if (cmp < 0) {
              throw new StaleEventError('MedicineRegistered event is older than manufacturer batch');
            }
            if (cmp === 0) {
              throw new ConflictingEventOrderError(
                'Conflicting event order at identical block position for manufacturer batch'
              );
            }
            nextMfrBatch = {
              ...existingMfr,
              unitCount: existingMfr.unitCount + 1,
              lastAppliedOrder: eventOrder,
              updatedAt: blockTimestamp
            };
          } else {
            nextMfrBatch = {
              batchKey: mfrKey,
              batchType: 'MANUFACTURER',
              gtin,
              batchNumber: prefetched.batchNumber,
              manufacturer,
              isQuarantined: false,
              quarantineReason: null,
              quarantineLiftReason: null,
              isRecalled: false,
              recallReason: null,
              safetyStatus: 'NORMAL',
              unitCount: 1,
              defectReportCount: 0,
              lastAppliedOrder: eventOrder,
              createdAt: blockTimestamp,
              updatedAt: blockTimestamp
            };
          }

          let nextGlobalBatch: BatchDocument;
          if (globalSnap.exists) {
            const existingGlobal = validateBatchIdentityOnUpdate(
              globalSnap.data(),
              globalKey,
              'GLOBAL',
              gtin,
              prefetched.batchNumber,
              null
            );
            const cmp = compareEventOrders(eventOrder, existingGlobal.lastAppliedOrder);
            if (cmp < 0) {
              throw new StaleEventError('MedicineRegistered event is older than global batch');
            }
            if (cmp === 0) {
              throw new ConflictingEventOrderError(
                'Conflicting event order at identical block position for global batch'
              );
            }
            nextGlobalBatch = {
              ...existingGlobal,
              unitCount: existingGlobal.unitCount + 1,
              lastAppliedOrder: eventOrder,
              updatedAt: blockTimestamp
            };
          } else {
            nextGlobalBatch = {
              batchKey: globalKey,
              batchType: 'GLOBAL',
              gtin,
              batchNumber: prefetched.batchNumber,
              manufacturer: null,
              isQuarantined: false,
              quarantineReason: null,
              quarantineLiftReason: null,
              isRecalled: false,
              recallReason: null,
              safetyStatus: 'NORMAL',
              unitCount: 1,
              defectReportCount: 0,
              lastAppliedOrder: eventOrder,
              createdAt: blockTimestamp,
              updatedAt: blockTimestamp
            };
          }

          const newUnit: MedicineUnitDocument = {
            medicineId,
            gtin,
            serialNumber,
            registeredBy: manufacturer,
            registeredAt: blockTimestamp,
            registeredAtOrder: eventOrder,
            batchNumber: prefetched.batchNumber,
            expiryDate: prefetched.expiryDate,
            expiryTimestamp: prefetched.expiryTimestamp,
            mfrBatchKey: mfrKey,
            globalBatchKey: globalKey,
            status: 'Registered',
            dispatchedTo: null,
            dispatchedAt: null,
            dispatchedAtOrder: null,
            receivedBy: null,
            receivedAt: null,
            receivedAtOrder: null,
            isQuarantined: false,
            quarantineReason: null,
            quarantinedBy: null,
            quarantinedAt: null,
            quarantineLiftReason: null,
            quarantineLiftedAt: null,
            isRecalled: false,
            recallReason: null,
            recalledBy: null,
            recalledAt: null,
            intakeSafetyHold: null,
            lastAppliedOrder: eventOrder,
            createdAt: blockTimestamp,
            updatedAt: blockTimestamp
          };

          const receipt = buildReceipt(
            regEvent,
            eventOrder,
            expectedCollections,
            expectedDocs,
            blockTimestamp,
            expectedAudit
          );

          assertEnginePreWriteLease(leaseWindow);
          tx.set(unitRef, newUnit);
          tx.set(mfrRef, nextMfrBatch);
          tx.set(globalRef, nextGlobalBatch);
          tx.set(receiptRef, receipt);

          return {
            status: 'MATERIALIZED',
            eventId: event.eventId,
            eventName: event.eventName,
            receipt
          };
        }

        // Duplicate/Historical Replay path (receiptPreSnap existed, no RPC pre-fetch needed)
        const [receiptSnap, unitSnap, cpSnap] = await Promise.all([
          tx.get(receiptRef),
          tx.get(unitRef),
          checkpointRef ? tx.get(checkpointRef) : Promise.resolve(undefined)
        ]);
        validateEngineLeaseWindow(cpSnap, fencing, [receiptSnap, unitSnap]);

        if (!receiptSnap.exists) {
          throw new InconsistentMaterializationStateError(
            event.eventId,
            'Receipt was absent inside replay transaction'
          );
        }
        assertRegistrationReceiptStructureBeforeUnit(
          receiptSnap.data(),
          regEvent,
          eventOrder,
          medicineId
        );

        if (!unitSnap.exists) {
          throw new InconsistentMaterializationStateError(
            event.eventId,
            'Referenced medicine_units document is missing for existing receipt'
          );
        }

        const unitDoc = validateMedicineUnitDocument(unitSnap.data(), medicineId);
        if (
          unitDoc.gtin !== gtin ||
          unitDoc.serialNumber !== serialNumber ||
          unitDoc.registeredBy !== manufacturer
        ) {
          throw new ConflictingEntityIdentityError(
            'Stored unit document immutable identity does not match MedicineRegistered event'
          );
        }

        const mfrDocId = mfrBatchDocId(unitDoc.mfrBatchKey);
        const globalDocId = globalBatchDocId(unitDoc.globalBatchKey);
        const [mfrSnap, globalSnap] = await Promise.all([
          tx.get(batchesCol.doc(mfrDocId)),
          tx.get(batchesCol.doc(globalDocId))
        ]);

        const expectedCollections = getExpectedCollectionsForEvent('MedicineRegistered');
        const expectedDocs = [
          unitIdPath,
          `${COLLECTION_BATCHES}/${mfrDocId}`,
          `${COLLECTION_BATCHES}/${globalDocId}`
        ];
        const expectedAudit: ReceiptAuditPayload = {
          medicineId,
          mfrBatchKey: unitDoc.mfrBatchKey,
          globalBatchKey: unitDoc.globalBatchKey
        };

        const receipt = validateMaterializedReceipt(
          receiptSnap.data(),
          regEvent,
          expectedCollections,
          expectedDocs,
          expectedAudit
        );

        if (!mfrSnap.exists || !globalSnap.exists) {
          throw new InconsistentMaterializationStateError(
            event.eventId,
            'Referenced batch document is missing for existing MedicineRegistered receipt'
          );
        }

        const mfrDoc = validateBatchIdentityOnUpdate(
          mfrSnap.data(),
          unitDoc.mfrBatchKey,
          'MANUFACTURER',
          unitDoc.gtin,
          unitDoc.batchNumber,
          unitDoc.registeredBy
        );
        const globalDoc = validateBatchIdentityOnUpdate(
          globalSnap.data(),
          unitDoc.globalBatchKey,
          'GLOBAL',
          unitDoc.gtin,
          unitDoc.batchNumber,
          null
        );

        assertMutableDocReplayOrdering(
          [unitDoc.lastAppliedOrder, mfrDoc.lastAppliedOrder, globalDoc.lastAppliedOrder],
          receipt.appliedOrder,
          receipt.eventId,
          event.eventId
        );
        if (
          compareEventOrders(unitDoc.registeredAtOrder, receipt.appliedOrder) !== 0 ||
          unitDoc.registeredAt.seconds !== blockTimestampSec ||
          mfrDoc.unitCount < 1 ||
          globalDoc.unitCount < 1
        ) {
          throw new InconsistentMaterializationStateError(
            event.eventId,
            'Stored registration metadata or batch counters disagree with MedicineRegistered receipt'
          );
        }
        if (compareEventOrders(unitDoc.lastAppliedOrder, receipt.appliedOrder) === 0) {
          if (unitDoc.status !== 'Registered') {
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'Unit status disagrees with MedicineRegistered at identical appliedOrder'
            );
          }
        }

        return {
          status: 'ALREADY_MATERIALIZED',
          eventId: event.eventId,
          eventName: event.eventName,
          receipt
        };
      });
    }

    // -----------------------------------------
    // 2. UNIT LIFECYCLE & UNIT SAFETY EVENTS
    // -----------------------------------------
    case 'MedicineDispatched':
    case 'MedicineReceived':
    case 'MedicineReceivedUnderSafetyHold':
    case 'MedicineQuarantined':
    case 'MedicineQuarantineLifted':
    case 'MedicineRecalled': {
      const rawArgs = event.args as unknown as Record<string, unknown>;
      const medicineId = assertBytes32(rawArgs.medicineId, 'args.medicineId');

      if (
        event.eventName === 'MedicineReceivedUnderSafetyHold' ||
        event.eventName === 'MedicineQuarantined' ||
        event.eventName === 'MedicineQuarantineLifted' ||
        event.eventName === 'MedicineRecalled'
      ) {
        assertExplicitEventTimestampMatchesBlock(rawArgs.timestamp, blockTimestampSec, event.eventId);
      }

      if (event.eventName === 'MedicineDispatched') {
        assertAddress(rawArgs.manufacturer, 'args.manufacturer');
        assertAddress(rawArgs.distributor, 'args.distributor');
      } else if (event.eventName === 'MedicineReceived') {
        assertAddress(rawArgs.distributor, 'args.distributor');
      } else if (event.eventName === 'MedicineReceivedUnderSafetyHold') {
        assertAddress(rawArgs.distributor, 'args.distributor');
        validateIntakeHoldStatus(rawArgs.effectiveSafetyStatus);
        if (typeof rawArgs.reason !== 'string') {
          throw new MaterializationError('Invalid args.reason: expected string');
        }
      } else {
        const gtin = assertNonEmptyString(rawArgs.gtin, 'args.gtin');
        const serialNumber = assertNonEmptyString(rawArgs.serialNumber, 'args.serialNumber');
        assertNonEmptyString(rawArgs.reason, 'args.reason');
        assertAddress(rawArgs.initiator, 'args.initiator');
        if (deriveMedicineId(gtin, serialNumber) !== medicineId) {
          throw new ConflictingEntityIdentityError(
            `${event.eventName} medicineId does not match keccak256(gtin, serialNumber)`
          );
        }
      }

      const expectedCollections = getExpectedCollectionsForEvent(event.eventName);
      const expectedDocs = [`${COLLECTION_MEDICINE_UNITS}/${medicineId}`];
      const expectedAudit: ReceiptAuditPayload = { medicineId };
      const unitRef = unitsCol.doc(medicineId);

      return db.runTransaction(async (tx) => {
        const [receiptSnap, unitSnap, cpSnap] = await Promise.all([
          tx.get(receiptRef),
          tx.get(unitRef),
          checkpointRef ? tx.get(checkpointRef) : Promise.resolve(undefined)
        ]);
        const leaseWindow = validateEngineLeaseWindow(cpSnap, fencing, [receiptSnap, unitSnap]);

        if (receiptSnap.exists) {
          const receipt = validateMaterializedReceipt(
            receiptSnap.data(),
            event,
            expectedCollections,
            expectedDocs,
            expectedAudit
          );
          if (!unitSnap.exists) {
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'Referenced medicine unit document is missing on replay'
            );
          }
          const unitDoc = validateMedicineUnitDocument(unitSnap.data(), medicineId);

          if (event.eventName === 'MedicineDispatched') {
            if (
              unitDoc.registeredBy !== String(rawArgs.manufacturer).toLowerCase() ||
              unitDoc.dispatchedTo !== String(rawArgs.distributor).toLowerCase()
            ) {
              throw new ConflictingEntityIdentityError(
                'Stored unit dispatch ownership disagrees with MedicineDispatched on replay'
              );
            }
          } else if (
            event.eventName === 'MedicineReceived' ||
            event.eventName === 'MedicineReceivedUnderSafetyHold'
          ) {
            if (
              unitDoc.receivedBy !== null &&
              unitDoc.receivedBy !== String(rawArgs.distributor).toLowerCase()
            ) {
              throw new ConflictingEntityIdentityError(
                'Stored unit receivedBy disagrees with receipt event on replay'
              );
            }
          } else if (
            event.eventName === 'MedicineQuarantined' ||
            event.eventName === 'MedicineQuarantineLifted' ||
            event.eventName === 'MedicineRecalled'
          ) {
            if (unitDoc.gtin !== rawArgs.gtin || unitDoc.serialNumber !== rawArgs.serialNumber) {
              throw new ConflictingEntityIdentityError(
                'Stored unit gtin/serialNumber disagrees with safety event on replay'
              );
            }
          }

          assertMutableDocReplayOrdering(
            [unitDoc.lastAppliedOrder],
            receipt.appliedOrder,
            receipt.eventId,
            event.eventId
          );

          if (compareEventOrders(unitDoc.lastAppliedOrder, receipt.appliedOrder) === 0) {
            assertUnitExactReplayAgreement(event, unitDoc, receipt.appliedOrder, blockTimestampSec);
          }

          return {
            status: 'ALREADY_MATERIALIZED',
            eventId: event.eventId,
            eventName: event.eventName,
            receipt
          };
        }

        if (!unitSnap.exists) {
          throw new EntityNotFoundError(
            `Cannot apply ${event.eventName}: medicine unit "${medicineId}" not found`
          );
        }

        const existingUnit = validateMedicineUnitDocument(unitSnap.data(), medicineId);
        const cmp = compareEventOrders(eventOrder, existingUnit.lastAppliedOrder);
        if (cmp < 0) {
          throw new StaleEventError(`${event.eventName} event is older than stored unit state`);
        }
        if (cmp === 0) {
          throw new ConflictingEventOrderError(
            `${event.eventName} collides with existing unit order without matching receipt`
          );
        }

        let updatedUnit: MedicineUnitDocument;

        if (event.eventName === 'MedicineDispatched') {
          const mfr = String(rawArgs.manufacturer).toLowerCase();
          const dist = String(rawArgs.distributor).toLowerCase();
          if (existingUnit.status !== 'Registered') {
            throw new InvalidLifecycleTransitionError(
              `Cannot dispatch medicine unit from status "${existingUnit.status}"`
            );
          }
          if (existingUnit.registeredBy !== mfr) {
            throw new ConflictingEntityIdentityError(
              'Dispatching manufacturer does not match registering manufacturer'
            );
          }
          updatedUnit = {
            ...existingUnit,
            status: 'Dispatched',
            dispatchedTo: dist,
            dispatchedAt: blockTimestamp,
            dispatchedAtOrder: eventOrder,
            lastAppliedOrder: eventOrder,
            updatedAt: blockTimestamp
          };
        } else if (event.eventName === 'MedicineReceived') {
          const dist = String(rawArgs.distributor).toLowerCase();
          if (existingUnit.status !== 'Dispatched') {
            throw new InvalidLifecycleTransitionError(
              `Cannot receive medicine unit from status "${existingUnit.status}"`
            );
          }
          if (!existingUnit.dispatchedTo || existingUnit.dispatchedTo.toLowerCase() !== dist) {
            throw new DistributorMismatchError(
              'Receiving distributor does not match dispatched distributor'
            );
          }
          updatedUnit = {
            ...existingUnit,
            status: 'Received',
            receivedBy: dist,
            receivedAt: blockTimestamp,
            receivedAtOrder: eventOrder,
            lastAppliedOrder: eventOrder,
            updatedAt: blockTimestamp
          };
        } else if (event.eventName === 'MedicineReceivedUnderSafetyHold') {
          const dist = String(rawArgs.distributor).toLowerCase();
          if (existingUnit.status !== 'Dispatched') {
            throw new InvalidLifecycleTransitionError(
              `Cannot receive medicine unit under hold from status "${existingUnit.status}"`
            );
          }
          if (!existingUnit.dispatchedTo || existingUnit.dispatchedTo.toLowerCase() !== dist) {
            throw new DistributorMismatchError(
              'Receiving distributor does not match dispatched distributor'
            );
          }
          const holdStatus = validateIntakeHoldStatus(rawArgs.effectiveSafetyStatus);
          const holdReason = rawArgs.reason as string;
          const recordedAt = validateAndConvertTimestamp(String(rawArgs.timestamp));
          updatedUnit = {
            ...existingUnit,
            status: 'Received',
            receivedBy: dist,
            receivedAt: recordedAt,
            receivedAtOrder: eventOrder,
            intakeSafetyHold: {
              occurredUnderHold: true,
              holdStatusAtIntake: holdStatus,
              holdReasonAtIntake: holdReason,
              recordedAt,
              intakeEventId: event.eventId
            },
            lastAppliedOrder: eventOrder,
            updatedAt: blockTimestamp
          };
        } else if (event.eventName === 'MedicineQuarantined') {
          if (existingUnit.gtin !== rawArgs.gtin || existingUnit.serialNumber !== rawArgs.serialNumber) {
            throw new ConflictingEntityIdentityError(
              'MedicineQuarantined gtin/serialNumber disagrees with unit document'
            );
          }
          const reason = String(rawArgs.reason);
          const initiator = String(rawArgs.initiator).toLowerCase();
          const quarantinedAt = validateAndConvertTimestamp(String(rawArgs.timestamp));
          updatedUnit = {
            ...existingUnit,
            isQuarantined: true,
            quarantineReason: reason,
            quarantinedBy: initiator,
            quarantinedAt,
            quarantineLiftReason: null,
            quarantineLiftedAt: null,
            lastAppliedOrder: eventOrder,
            updatedAt: blockTimestamp
          };
        } else if (event.eventName === 'MedicineQuarantineLifted') {
          if (existingUnit.gtin !== rawArgs.gtin || existingUnit.serialNumber !== rawArgs.serialNumber) {
            throw new ConflictingEntityIdentityError(
              'MedicineQuarantineLifted gtin/serialNumber disagrees with unit document'
            );
          }
          if (!existingUnit.isQuarantined) {
            throw new InvalidLifecycleTransitionError(
              'Cannot lift quarantine on medicine unit that is not quarantined'
            );
          }
          const reason = String(rawArgs.reason);
          const quarantineLiftedAt = validateAndConvertTimestamp(String(rawArgs.timestamp));
          updatedUnit = {
            ...existingUnit,
            isQuarantined: false,
            quarantineReason: null,
            quarantineLiftReason: reason,
            quarantineLiftedAt,
            lastAppliedOrder: eventOrder,
            updatedAt: blockTimestamp
          };
        } else {
          // MedicineRecalled (strictly irreversible)
          if (existingUnit.gtin !== rawArgs.gtin || existingUnit.serialNumber !== rawArgs.serialNumber) {
            throw new ConflictingEntityIdentityError(
              'MedicineRecalled gtin/serialNumber disagrees with unit document'
            );
          }
          const reason = String(rawArgs.reason);
          const initiator = String(rawArgs.initiator).toLowerCase();
          const recalledAt = validateAndConvertTimestamp(String(rawArgs.timestamp));
          updatedUnit = {
            ...existingUnit,
            isRecalled: true,
            recallReason: reason,
            recalledBy: initiator,
            recalledAt,
            lastAppliedOrder: eventOrder,
            updatedAt: blockTimestamp
          };
        }

        const receipt = buildReceipt(
          event,
          eventOrder,
          expectedCollections,
          expectedDocs,
          blockTimestamp,
          expectedAudit
        );

        assertEnginePreWriteLease(leaseWindow);
        tx.set(unitRef, updatedUnit);
        tx.set(receiptRef, receipt);

        return {
          status: 'MATERIALIZED',
          eventId: event.eventId,
          eventName: event.eventName,
          receipt
        };
      });
    }

    // -----------------------------------------
    // 3. MANUFACTURER & GLOBAL BATCH SAFETY EVENTS
    // -----------------------------------------
    case 'MfrBatchQuarantined':
    case 'MfrBatchQuarantineLifted':
    case 'MfrBatchRecalled':
    case 'GlobalBatchQuarantined':
    case 'GlobalBatchQuarantineLifted':
    case 'GlobalBatchRecalled': {
      const rawArgs = event.args as unknown as Record<string, unknown>;
      const isMfrBatch = event.eventName.startsWith('MfrBatch');

      const gtin = assertNonEmptyString(rawArgs.gtin, 'args.gtin');
      const batchNumber = assertNonEmptyString(rawArgs.batchNumber, 'args.batchNumber');
      const reason = assertNonEmptyString(rawArgs.reason, 'args.reason');
      assertAddress(rawArgs.initiator, 'args.initiator');
      assertExplicitEventTimestampMatchesBlock(rawArgs.timestamp, blockTimestampSec, event.eventId);

      let batchKey: string;
      let batchDocId: string;
      let expectedMfr: string | null;

      if (isMfrBatch) {
        batchKey = assertBytes32(rawArgs.mfrBatchKey, 'args.mfrBatchKey');
        expectedMfr = assertAddress(rawArgs.manufacturer, 'args.manufacturer');
        if (deriveMfrBatchKey(expectedMfr, gtin, batchNumber) !== batchKey) {
          throw new BatchIdentityMismatchError(
            batchKey,
            'Emitted mfrBatchKey does not match keccak256(manufacturer, gtin, batchNumber)'
          );
        }
        batchDocId = mfrBatchDocId(batchKey);
      } else {
        batchKey = assertBytes32(rawArgs.globalBatchKey, 'args.globalBatchKey');
        expectedMfr = null;
        if (deriveGlobalBatchKey(gtin, batchNumber) !== batchKey) {
          throw new BatchIdentityMismatchError(
            batchKey,
            'Emitted globalBatchKey does not match keccak256(gtin, batchNumber)'
          );
        }
        batchDocId = globalBatchDocId(batchKey);
      }

      const expectedCollections = getExpectedCollectionsForEvent(event.eventName);
      const expectedDocs = [`${COLLECTION_BATCHES}/${batchDocId}`];
      const expectedAudit: ReceiptAuditPayload = isMfrBatch
        ? { mfrBatchKey: batchKey }
        : { globalBatchKey: batchKey };

      const batchRef = batchesCol.doc(batchDocId);
      const batchTs = validateAndConvertTimestamp(String(rawArgs.timestamp));

      return db.runTransaction(async (tx) => {
        const [receiptSnap, batchSnap, cpSnap] = await Promise.all([
          tx.get(receiptRef),
          tx.get(batchRef),
          checkpointRef ? tx.get(checkpointRef) : Promise.resolve(undefined)
        ]);
        const leaseWindow = validateEngineLeaseWindow(cpSnap, fencing, [receiptSnap, batchSnap]);

        if (receiptSnap.exists) {
          const receipt = validateMaterializedReceipt(
            receiptSnap.data(),
            event,
            expectedCollections,
            expectedDocs,
            expectedAudit
          );
          if (!batchSnap.exists) {
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'Referenced batch document is missing on replay'
            );
          }
          const batchDoc = validateBatchIdentityOnUpdate(
            batchSnap.data(),
            batchKey,
            isMfrBatch ? 'MANUFACTURER' : 'GLOBAL',
            gtin,
            batchNumber,
            expectedMfr
          );

          assertMutableDocReplayOrdering(
            [batchDoc.lastAppliedOrder],
            receipt.appliedOrder,
            receipt.eventId,
            event.eventId
          );

          if (compareEventOrders(batchDoc.lastAppliedOrder, receipt.appliedOrder) === 0) {
            assertBatchExactReplayAgreement(
              event.eventName,
              batchDoc,
              reason,
              blockTimestampSec,
              event.eventId
            );
          }

          return {
            status: 'ALREADY_MATERIALIZED',
            eventId: event.eventId,
            eventName: event.eventName,
            receipt
          };
        }

        let nextBatch: BatchDocument;

        if (batchSnap.exists) {
          const existing = validateBatchIdentityOnUpdate(
            batchSnap.data(),
            batchKey,
            isMfrBatch ? 'MANUFACTURER' : 'GLOBAL',
            gtin,
            batchNumber,
            expectedMfr
          );
          const cmp = compareEventOrders(eventOrder, existing.lastAppliedOrder);
          if (cmp < 0) {
            throw new StaleEventError(`${event.eventName} event is older than stored batch state`);
          }
          if (cmp === 0) {
            throw new ConflictingEventOrderError(
              `${event.eventName} collides with existing batch order without matching receipt`
            );
          }

          if (event.eventName.endsWith('Quarantined')) {
            nextBatch = {
              ...existing,
              isQuarantined: true,
              quarantineReason: reason,
              safetyStatus: computeBatchSafetyStatus(existing.isRecalled, true),
              lastAppliedOrder: eventOrder,
              updatedAt: batchTs
            };
          } else if (event.eventName.endsWith('QuarantineLifted')) {
            if (!existing.isQuarantined) {
              throw new InvalidLifecycleTransitionError(
                `Cannot lift quarantine on batch "${batchDocId}" that is not quarantined`
              );
            }
            nextBatch = {
              ...existing,
              isQuarantined: false,
              quarantineReason: null,
              quarantineLiftReason: reason,
              safetyStatus: computeBatchSafetyStatus(existing.isRecalled, false),
              lastAppliedOrder: eventOrder,
              updatedAt: batchTs
            };
          } else {
            // Recalled (strictly irreversible)
            nextBatch = {
              ...existing,
              isRecalled: true,
              recallReason: reason,
              safetyStatus: 'RECALLED',
              lastAppliedOrder: eventOrder,
              updatedAt: batchTs
            };
          }
        } else {
          if (event.eventName.endsWith('QuarantineLifted')) {
            throw new InvalidLifecycleTransitionError(
              `Cannot lift quarantine on missing batch "${batchDocId}"`
            );
          }
          const isQuarantined = event.eventName.endsWith('Quarantined');
          const isRecalled = event.eventName.endsWith('Recalled');

          nextBatch = {
            batchKey,
            batchType: isMfrBatch ? 'MANUFACTURER' : 'GLOBAL',
            gtin,
            batchNumber,
            manufacturer: expectedMfr,
            isQuarantined,
            quarantineReason: isQuarantined ? reason : null,
            quarantineLiftReason: null,
            isRecalled,
            recallReason: isRecalled ? reason : null,
            safetyStatus: computeBatchSafetyStatus(isRecalled, isQuarantined),
            unitCount: 0,
            defectReportCount: 0,
            lastAppliedOrder: eventOrder,
            createdAt: batchTs,
            updatedAt: batchTs
          };
        }

        const receipt = buildReceipt(
          event,
          eventOrder,
          expectedCollections,
          expectedDocs,
          blockTimestamp,
          expectedAudit
        );

        assertEnginePreWriteLease(leaseWindow);
        tx.set(batchRef, nextBatch);
        tx.set(receiptRef, receipt);

        return {
          status: 'MATERIALIZED',
          eventId: event.eventId,
          eventName: event.eventName,
          receipt
        };
      });
    }

    // -----------------------------------------
    // 4. PARTICIPANT AUTHORIZATION & REVOCATION
    // -----------------------------------------
    case 'ManufacturerAuthorized':
    case 'ManufacturerRevoked':
    case 'DistributorAuthorized':
    case 'DistributorRevoked': {
      const rawArgs = event.args as unknown as Record<string, unknown>;
      const isMfrEvent = event.eventName.startsWith('Manufacturer');
      const isAuthEvent = event.eventName.endsWith('Authorized');

      const address = isMfrEvent
        ? assertAddress(rawArgs.manufacturer, 'args.manufacturer')
        : assertAddress(rawArgs.distributor, 'args.distributor');

      const docId = participantDocId(address);
      const expectedCollections = getExpectedCollectionsForEvent(event.eventName);
      const expectedDocs = [`${COLLECTION_PARTICIPANTS}/${docId}`];
      const expectedAudit: ReceiptAuditPayload = { participant: address };
      const participantRef = participantsCol.doc(docId);

      return db.runTransaction(async (tx) => {
        const [receiptSnap, participantSnap, cpSnap] = await Promise.all([
          tx.get(receiptRef),
          tx.get(participantRef),
          checkpointRef ? tx.get(checkpointRef) : Promise.resolve(undefined)
        ]);
        const leaseWindow = validateEngineLeaseWindow(cpSnap, fencing, [
          receiptSnap,
          participantSnap
        ]);

        // Branch 1A / 1B: Existing Receipt Validation
        if (receiptSnap.exists) {
          const receipt = validateMaterializedReceipt(
            receiptSnap.data(),
            event,
            expectedCollections,
            expectedDocs,
            expectedAudit
          );

          if (!participantSnap.exists) {
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'Referenced participant document is missing on duplicate replay'
            );
          }

          // Deep structural invariant validation before accepting duplicate/historical replay
          const participantDoc = validateParticipantDocument(participantSnap.data(), address);

          assertMutableDocReplayOrdering(
            [participantDoc.lastAppliedOrder],
            receipt.appliedOrder,
            receipt.eventId,
            event.eventId
          );

          if (compareEventOrders(participantDoc.lastAppliedOrder, receipt.appliedOrder) === 0) {
            assertParticipantExactReplayAgreement(event.eventName, participantDoc, receipt.appliedOrder, event.eventId);
          }

          return {
            status: 'ALREADY_MATERIALIZED',
            eventId: event.eventId,
            eventName: event.eventName,
            receipt
          };
        }

        // No receipt exists: evaluate Stage 1 Mandatory Ordering then Stage 2 Transition Matrix
        let nextParticipant: ParticipantDocument;

        if (participantSnap.exists) {
          // Branch 1E: Corrupted document throws CorruptedDocumentError
          const existing = validateParticipantDocument(participantSnap.data(), address);

          // Branch 1C / 1D: Mandatory Ordering Stage BEFORE any role transition
          const cmp = compareEventOrders(eventOrder, existing.lastAppliedOrder);
          if (cmp < 0) {
            throw new StaleEventError(
              `Participant event "${event.eventName}" is stale and cannot mutate newer participant state`
            );
          }
          if (cmp === 0) {
            throw new ConflictingEventOrderError(
              `Conflicting participant event "${event.eventName}" at identical block order`
            );
          }

          // Stage 2: Validated 4x4 Role Transition Matrix
          if (isMfrEvent && isAuthEvent) {
            if (existing.isManufacturer) {
              throw new InconsistentPersistedStateError(
                'Impossible ManufacturerAuthorized transition: manufacturer role is already active'
              );
            }
            const nextMfr = true;
            const nextDist = existing.isDistributor;
            nextParticipant = {
              ...existing,
              isManufacturer: nextMfr,
              isDistributor: nextDist,
              roles: deriveExpectedParticipantRoles(nextMfr, nextDist),
              manufacturerAuthorizedOrder: eventOrder,
              lastAppliedOrder: eventOrder,
              updatedAt: blockTimestamp
            };
          } else if (isMfrEvent && !isAuthEvent) {
            if (!existing.isManufacturer) {
              throw new InconsistentPersistedStateError(
                'Impossible ManufacturerRevoked transition: manufacturer role is not active'
              );
            }
            const nextMfr = false;
            const nextDist = existing.isDistributor;
            nextParticipant = {
              ...existing,
              isManufacturer: nextMfr,
              isDistributor: nextDist,
              roles: deriveExpectedParticipantRoles(nextMfr, nextDist),
              manufacturerRevokedOrder: eventOrder,
              lastAppliedOrder: eventOrder,
              updatedAt: blockTimestamp
            };
          } else if (!isMfrEvent && isAuthEvent) {
            if (existing.isDistributor) {
              throw new InconsistentPersistedStateError(
                'Impossible DistributorAuthorized transition: distributor role is already active'
              );
            }
            const nextMfr = existing.isManufacturer;
            const nextDist = true;
            nextParticipant = {
              ...existing,
              isManufacturer: nextMfr,
              isDistributor: nextDist,
              roles: deriveExpectedParticipantRoles(nextMfr, nextDist),
              distributorAuthorizedOrder: eventOrder,
              lastAppliedOrder: eventOrder,
              updatedAt: blockTimestamp
            };
          } else {
            if (!existing.isDistributor) {
              throw new InconsistentPersistedStateError(
                'Impossible DistributorRevoked transition: distributor role is not active'
              );
            }
            const nextMfr = existing.isManufacturer;
            const nextDist = false;
            nextParticipant = {
              ...existing,
              isManufacturer: nextMfr,
              isDistributor: nextDist,
              roles: deriveExpectedParticipantRoles(nextMfr, nextDist),
              distributorRevokedOrder: eventOrder,
              lastAppliedOrder: eventOrder,
              updatedAt: blockTimestamp
            };
          }
        } else {
          // State 1: Uninitialized participant (no active roles)
          if (!isAuthEvent) {
            throw new InconsistentPersistedStateError(
              `Impossible ${event.eventName} transition on uninitialized participant`
            );
          }

          const nextMfr = isMfrEvent;
          const nextDist = !isMfrEvent;
          nextParticipant = {
            address,
            isManufacturer: nextMfr,
            isDistributor: nextDist,
            roles: deriveExpectedParticipantRoles(nextMfr, nextDist),
            manufacturerAuthorizedOrder: isMfrEvent ? eventOrder : null,
            manufacturerRevokedOrder: null,
            distributorAuthorizedOrder: !isMfrEvent ? eventOrder : null,
            distributorRevokedOrder: null,
            lastAppliedOrder: eventOrder,
            createdAt: blockTimestamp,
            updatedAt: blockTimestamp
          };
        }

        const receipt = buildReceipt(
          event,
          eventOrder,
          expectedCollections,
          expectedDocs,
          blockTimestamp,
          expectedAudit
        );

        assertEnginePreWriteLease(leaseWindow);
        tx.set(participantRef, nextParticipant);
        tx.set(receiptRef, receipt);

        return {
          status: 'MATERIALIZED',
          eventId: event.eventId,
          eventName: event.eventName,
          receipt
        };
      });
    }

    // -----------------------------------------
    // 5. DEFECT REPORTING & 12-GATE CALLDATA FALLBACK
    // -----------------------------------------
    case 'DefectReported': {
      const defectEvent = event as DecodedEvent<'DefectReported'>;
      const mfrBatchKey = assertBytes32(defectEvent.args.mfrBatchKey, 'args.mfrBatchKey');
      const reporter = assertAddress(defectEvent.args.reporter, 'args.reporter');
      const gtin = assertNonEmptyString(defectEvent.args.gtin, 'args.gtin');
      const batchNumber = assertNonEmptyString(defectEvent.args.batchNumber, 'args.batchNumber');
      const reason = assertNonEmptyString(defectEvent.args.reason, 'args.reason');
      if (typeof defectEvent.args.evidenceURI !== 'string') {
        throw new MaterializationError('Invalid args.evidenceURI: must be a string');
      }
      const evidenceURI = defectEvent.args.evidenceURI;

      assertExplicitEventTimestampMatchesBlock(
        defectEvent.args.timestamp,
        blockTimestampSec,
        event.eventId
      );
      const reportedAt = validateAndConvertTimestamp(defectEvent.args.timestamp);

      const mfrDocId = mfrBatchDocId(mfrBatchKey);
      const defectRef = defectsCol.doc(event.eventId);
      const mfrBatchRef = batchesCol.doc(mfrDocId);

      // Check receipt and batch outside transaction; run 12-gate calldata fallback ONLY if needed
      const [receiptPreSnap, batchPreSnap] = await Promise.all([
        receiptRef.get(),
        mfrBatchRef.get()
      ]);

      let verifiedFallbackMfr: string | undefined;
      if (!receiptPreSnap.exists && !batchPreSnap.exists) {
        const res = await verifyDefectReportedCalldata(rpcClient, expectedContract, defectEvent);
        verifiedFallbackMfr = res.manufacturer;
      }

      const expectedCollections = getExpectedCollectionsForEvent('DefectReported');
      const expectedDocs = [
        `${COLLECTION_DEFECT_REPORTS}/${event.eventId}`,
        `${COLLECTION_BATCHES}/${mfrDocId}`
      ];
      const expectedAudit: ReceiptAuditPayload = { mfrBatchKey };

      return db.runTransaction(async (tx) => {
        const [receiptSnap, defectSnap, batchSnap, cpSnap] = await Promise.all([
          tx.get(receiptRef),
          tx.get(defectRef),
          tx.get(mfrBatchRef),
          checkpointRef ? tx.get(checkpointRef) : Promise.resolve(undefined)
        ]);
        const leaseWindow = validateEngineLeaseWindow(cpSnap, fencing, [
          receiptSnap,
          defectSnap,
          batchSnap
        ]);

        if (receiptSnap.exists) {
          const receipt = validateMaterializedReceipt(
            receiptSnap.data(),
            defectEvent,
            expectedCollections,
            expectedDocs,
            expectedAudit
          );

          if (!defectSnap.exists || !batchSnap.exists) {
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'Referenced defect report or manufacturer batch document is missing on replay'
            );
          }

          const defectDoc = validateDefectReportDocument(defectSnap.data(), event.eventId);
          if (
            defectDoc.mfrBatchKey !== mfrBatchKey ||
            defectDoc.reporter !== reporter ||
            defectDoc.gtin !== gtin ||
            defectDoc.batchNumber !== batchNumber ||
            defectDoc.reason !== reason ||
            defectDoc.evidenceURI !== evidenceURI ||
            defectDoc.reportedAt.seconds !== reportedAt.seconds
          ) {
            throw new ConflictingEntityIdentityError(
              'Stored defect_reports document disagrees with DefectReported event'
            );
          }

          // Defect reports are immutable: Outcome A (<) and Outcome C (>) both fail!
          const defectOrderCmp = compareEventOrders(defectDoc.appliedOrder, receipt.appliedOrder);
          if (defectOrderCmp !== 0 || defectDoc.appliedOrder.eventId !== receipt.eventId) {
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'Immutable defect_reports document order disagrees with receipt'
            );
          }

          const batchDoc = validateBatchDocument(batchSnap.data(), mfrBatchKey);
          if (
            batchDoc.batchType !== 'MANUFACTURER' ||
            batchDoc.gtin !== gtin ||
            batchDoc.batchNumber !== batchNumber
          ) {
            throw new BatchIdentityMismatchError(
              mfrBatchKey,
              'Stored batch document identity disagrees with DefectReported event'
            );
          }

          assertMutableDocReplayOrdering(
            [batchDoc.lastAppliedOrder],
            receipt.appliedOrder,
            receipt.eventId,
            event.eventId
          );

          if (batchDoc.defectReportCount < 1) {
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'Stored batch defectReportCount disagrees with DefectReported receipt'
            );
          }

          if (
            compareEventOrders(batchDoc.lastAppliedOrder, receipt.appliedOrder) === 0 &&
            batchDoc.updatedAt.seconds !== reportedAt.seconds
          ) {
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'Stored batch updatedAt disagrees with DefectReported at identical appliedOrder'
            );
          }

          return {
            status: 'ALREADY_MATERIALIZED',
            eventId: event.eventId,
            eventName: event.eventName,
            receipt
          };
        }

        if (defectSnap.exists) {
          throw new InconsistentMaterializationStateError(
            event.eventId,
            'Defect report already exists without corresponding materialization receipt'
          );
        }

        let nextBatch: BatchDocument;
        if (batchSnap.exists) {
          const existingBatch = validateBatchDocument(batchSnap.data(), mfrBatchKey);
          if (
            existingBatch.batchType !== 'MANUFACTURER' ||
            existingBatch.gtin !== gtin ||
            existingBatch.batchNumber !== batchNumber ||
            !existingBatch.manufacturer ||
            deriveMfrBatchKey(existingBatch.manufacturer, gtin, batchNumber) !== mfrBatchKey
          ) {
            throw new BatchIdentityMismatchError(
              mfrBatchKey,
              'Existing batch document identity disagrees with DefectReported event'
            );
          }

          const cmp = compareEventOrders(eventOrder, existingBatch.lastAppliedOrder);
          if (cmp < 0) {
            throw new StaleEventError(
              'DefectReported event is older than stored manufacturer batch state'
            );
          }
          if (cmp === 0) {
            throw new ConflictingEventOrderError(
              'DefectReported event collides with existing batch order without matching receipt'
            );
          }

          nextBatch = {
            ...existingBatch,
            defectReportCount: existingBatch.defectReportCount + 1,
            lastAppliedOrder: eventOrder,
            updatedAt: reportedAt
          };
        } else {
          if (!verifiedFallbackMfr) {
            throw new CalldataVerificationError(
              'Manufacturer batch document missing and verified calldata manufacturer unavailable'
            );
          }

          nextBatch = {
            batchKey: mfrBatchKey,
            batchType: 'MANUFACTURER',
            gtin,
            batchNumber,
            manufacturer: verifiedFallbackMfr,
            isQuarantined: false,
            quarantineReason: null,
            quarantineLiftReason: null,
            isRecalled: false,
            recallReason: null,
            safetyStatus: 'NORMAL',
            unitCount: 0,
            defectReportCount: 1,
            lastAppliedOrder: eventOrder,
            createdAt: reportedAt,
            updatedAt: reportedAt
          };
        }

        const newDefect: DefectReportDocument = {
          defectId: event.eventId,
          mfrBatchKey,
          reporter,
          gtin,
          batchNumber,
          reason,
          evidenceURI,
          reportedAt,
          appliedOrder: eventOrder
        };

        const receipt = buildReceipt(
          defectEvent,
          eventOrder,
          expectedCollections,
          expectedDocs,
          blockTimestamp,
          expectedAudit
        );

        assertEnginePreWriteLease(leaseWindow);
        tx.set(defectRef, newDefect);
        tx.set(mfrBatchRef, nextBatch);
        tx.set(receiptRef, receipt);

        return {
          status: 'MATERIALIZED',
          eventId: event.eventId,
          eventName: event.eventName,
          receipt
        };
      });
    }

    // -----------------------------------------
    // 6. TRANSFER AUTHORIZATION USED (4-CASE MATRIX)
    // -----------------------------------------
    case 'TransferAuthorizationUsed': {
      const authEvent = event as DecodedEvent<'TransferAuthorizationUsed'>;
      const manufacturer = assertAddress(authEvent.args.manufacturer, 'args.manufacturer');
      const distributor = assertAddress(authEvent.args.distributor, 'args.distributor');
      const nonce = authEvent.args.nonce;
      if (typeof nonce !== 'string' || !UNSIGNED_INT_REGEX.test(nonce)) {
        throw new MaterializationError('Invalid args.nonce: expected non-negative decimal uint256 string');
      }

      const authKey = transferAuthorizationDocId(manufacturer, nonce);
      const expectedCollections = getExpectedCollectionsForEvent('TransferAuthorizationUsed');
      const expectedDocs = [`${COLLECTION_TRANSFER_AUTHORIZATIONS}/${authKey}`];
      const expectedAudit: ReceiptAuditPayload = {
        manufacturer,
        distributor,
        nonce
      };

      const authRef = authsCol.doc(authKey);

      return db.runTransaction(async (tx) => {
        const [receiptSnap, authSnap, cpSnap] = await Promise.all([
          tx.get(receiptRef),
          tx.get(authRef),
          checkpointRef ? tx.get(checkpointRef) : Promise.resolve(undefined)
        ]);
        const leaseWindow = validateEngineLeaseWindow(cpSnap, fencing, [receiptSnap, authSnap]);

        // Case 1 & Case 2: Receipt exists
        if (receiptSnap.exists) {
          const receipt = validateMaterializedReceipt(
            receiptSnap.data(),
            authEvent,
            expectedCollections,
            expectedDocs,
            expectedAudit
          );

          // Case 2: Receipt exists BUT Audit doc missing
          if (!authSnap.exists) {
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'TransferAuthorizationUsed receipt exists but audit document is missing'
            );
          }

          // Case 1: Validate all 12 immutable fields + immutable ordering
          const authDoc = validateTransferAuthorizationDocument(authSnap.data(), authKey);
          if (
            authDoc.manufacturer !== manufacturer ||
            authDoc.distributor !== distributor ||
            authDoc.nonce !== nonce ||
            authDoc.eventId !== event.eventId ||
            authDoc.blockHash !== event.blockHash.toLowerCase() ||
            authDoc.blockNumber !== event.blockNumber ||
            authDoc.transactionHash !== event.transactionHash.toLowerCase() ||
            authDoc.transactionIndex !== event.transactionIndex ||
            authDoc.logIndex !== event.logIndex ||
            authDoc.usedAt.seconds !== blockTimestampSec ||
            compareEventOrders(authDoc.appliedOrder, receipt.appliedOrder) !== 0 ||
            receipt.auditPayload?.manufacturer?.toLowerCase() !== authDoc.manufacturer ||
            receipt.auditPayload?.distributor?.toLowerCase() !== authDoc.distributor ||
            receipt.auditPayload?.nonce !== authDoc.nonce
          ) {
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'Immutable transfer_authorizations document disagrees with event or receipt'
            );
          }

          return {
            status: 'ALREADY_MATERIALIZED',
            eventId: event.eventId,
            eventName: event.eventName,
            receipt
          };
        }

        // Case 3: Receipt missing BUT Audit doc exists
        if (authSnap.exists) {
          const authDoc = validateTransferAuthorizationDocument(authSnap.data(), authKey);
          if (authDoc.eventId === event.eventId) {
            throw new InconsistentMaterializationStateError(
              event.eventId,
              'Transfer authorization audit record exists without materialization receipt'
            );
          }
          throw new ConflictingNonceError(
            `Conflicting nonce reuse detected for key "${authKey}"`
          );
        }

        // Case 4: Both missing -> Clean first-time creation
        const newAuthDoc: TransferAuthorizationDocument = {
          authorizationKey: authKey,
          manufacturer,
          distributor,
          nonce,
          eventId: event.eventId,
          blockHash: event.blockHash.toLowerCase(),
          blockNumber: event.blockNumber,
          transactionHash: event.transactionHash.toLowerCase(),
          transactionIndex: event.transactionIndex,
          logIndex: event.logIndex,
          appliedOrder: eventOrder,
          usedAt: blockTimestamp
        };

        const receipt = buildReceipt(
          authEvent,
          eventOrder,
          expectedCollections,
          expectedDocs,
          blockTimestamp,
          expectedAudit
        );

        assertEnginePreWriteLease(leaseWindow);
        tx.set(authRef, newAuthDoc);
        tx.set(receiptRef, receipt);

        return {
          status: 'MATERIALIZED',
          eventId: event.eventId,
          eventName: event.eventName,
          receipt
        };
      });
    }
  }
}

function assertMutableDocReplayOrdering(
  docOrders: AppliedOrder[],
  receiptOrder: AppliedOrder,
  receiptEventId: string,
  incomingEventId: string
): void {
  for (const docOrder of docOrders) {
    const cmp = compareEventOrders(docOrder, receiptOrder);
    if (cmp < 0) {
      throw new InconsistentMaterializationStateError(
        incomingEventId,
        'Stored mutable document high-water mark is behind receipt appliedOrder'
      );
    }
    if (cmp === 0 && docOrder.eventId !== receiptEventId) {
      throw new ConflictingEventOrderError(
        `Stored document appliedOrder eventId disagrees with receipt at identical sequence position`
      );
    }
  }
}

function assertUnitExactReplayAgreement(
  event: DecodedEvent,
  unitDoc: MedicineUnitDocument,
  receiptOrder: AppliedOrder,
  blockTimestampSec: number
): void {
  const args = event.args as unknown as Record<string, unknown>;
  switch (event.eventName) {
    case 'MedicineDispatched':
      if (
        unitDoc.status !== 'Dispatched' ||
        unitDoc.dispatchedTo !== String(args.distributor).toLowerCase() ||
        !unitDoc.dispatchedAtOrder ||
        compareEventOrders(unitDoc.dispatchedAtOrder, receiptOrder) !== 0 ||
        !unitDoc.dispatchedAt ||
        unitDoc.dispatchedAt.seconds !== blockTimestampSec
      ) {
        throw new InconsistentMaterializationStateError(
          event.eventId,
          'Unit document state disagrees with MedicineDispatched at identical appliedOrder'
        );
      }
      break;
    case 'MedicineReceived':
      if (
        unitDoc.status !== 'Received' ||
        unitDoc.receivedBy !== String(args.distributor).toLowerCase() ||
        !unitDoc.receivedAtOrder ||
        compareEventOrders(unitDoc.receivedAtOrder, receiptOrder) !== 0 ||
        !unitDoc.receivedAt ||
        unitDoc.receivedAt.seconds !== blockTimestampSec
      ) {
        throw new InconsistentMaterializationStateError(
          event.eventId,
          'Unit document state disagrees with MedicineReceived at identical appliedOrder'
        );
      }
      break;
    case 'MedicineReceivedUnderSafetyHold': {
      const expectedHoldStatus = validateIntakeHoldStatus(args.effectiveSafetyStatus);
      const expectedTs = Number(args.timestamp);
      if (
        unitDoc.status !== 'Received' ||
        unitDoc.receivedBy !== String(args.distributor).toLowerCase() ||
        !unitDoc.receivedAtOrder ||
        compareEventOrders(unitDoc.receivedAtOrder, receiptOrder) !== 0 ||
        !unitDoc.receivedAt ||
        unitDoc.receivedAt.seconds !== expectedTs ||
        !unitDoc.intakeSafetyHold ||
        !unitDoc.intakeSafetyHold.occurredUnderHold ||
        unitDoc.intakeSafetyHold.holdStatusAtIntake !== expectedHoldStatus ||
        unitDoc.intakeSafetyHold.holdReasonAtIntake !== args.reason ||
        unitDoc.intakeSafetyHold.recordedAt.seconds !== expectedTs ||
        unitDoc.intakeSafetyHold.intakeEventId !== event.eventId
      ) {
        throw new InconsistentMaterializationStateError(
          event.eventId,
          'Unit document state disagrees with MedicineReceivedUnderSafetyHold at identical appliedOrder'
        );
      }
      break;
    }
    case 'MedicineQuarantined': {
      const expectedTs = Number(args.timestamp);
      if (
        !unitDoc.isQuarantined ||
        unitDoc.quarantineReason !== args.reason ||
        unitDoc.quarantinedBy !== String(args.initiator).toLowerCase() ||
        !unitDoc.quarantinedAt ||
        unitDoc.quarantinedAt.seconds !== expectedTs ||
        unitDoc.quarantineLiftReason !== null ||
        unitDoc.quarantineLiftedAt !== null
      ) {
        throw new InconsistentMaterializationStateError(
          event.eventId,
          'Unit document state disagrees with MedicineQuarantined at identical appliedOrder'
        );
      }
      break;
    }
    case 'MedicineQuarantineLifted': {
      const expectedTs = Number(args.timestamp);
      if (
        unitDoc.isQuarantined ||
        unitDoc.quarantineReason !== null ||
        unitDoc.quarantineLiftReason !== args.reason ||
        !unitDoc.quarantineLiftedAt ||
        unitDoc.quarantineLiftedAt.seconds !== expectedTs
      ) {
        throw new InconsistentMaterializationStateError(
          event.eventId,
          'Unit document state disagrees with MedicineQuarantineLifted at identical appliedOrder'
        );
      }
      break;
    }
    case 'MedicineRecalled': {
      const expectedTs = Number(args.timestamp);
      if (
        !unitDoc.isRecalled ||
        unitDoc.recallReason !== args.reason ||
        unitDoc.recalledBy !== String(args.initiator).toLowerCase() ||
        !unitDoc.recalledAt ||
        unitDoc.recalledAt.seconds !== expectedTs
      ) {
        throw new InconsistentMaterializationStateError(
          event.eventId,
          'Unit document state disagrees with MedicineRecalled at identical appliedOrder'
        );
      }
      break;
    }
  }
}

function assertBatchExactReplayAgreement(
  eventName: MediTraceEventName,
  batchDoc: BatchDocument,
  reason: string,
  blockTimestampSec: number,
  eventId: string
): void {
  if (batchDoc.updatedAt.seconds !== blockTimestampSec) {
    throw new InconsistentMaterializationStateError(
      eventId,
      'Batch document updatedAt disagrees with receipt at identical appliedOrder'
    );
  }
  if (
    eventName.endsWith('Quarantined') &&
    (!batchDoc.isQuarantined || batchDoc.quarantineReason !== reason)
  ) {
    throw new InconsistentMaterializationStateError(
      eventId,
      'Batch document quarantine state disagrees with receipt at identical appliedOrder'
    );
  }
  if (
    eventName.endsWith('QuarantineLifted') &&
    (batchDoc.isQuarantined ||
      batchDoc.quarantineReason !== null ||
      batchDoc.quarantineLiftReason !== reason)
  ) {
    throw new InconsistentMaterializationStateError(
      eventId,
      'Batch document quarantine lift disagrees with receipt at identical appliedOrder'
    );
  }
  if (
    eventName.endsWith('Recalled') &&
    (!batchDoc.isRecalled ||
      batchDoc.recallReason !== reason ||
      batchDoc.safetyStatus !== 'RECALLED')
  ) {
    throw new InconsistentMaterializationStateError(
      eventId,
      'Batch document recall state disagrees with receipt at identical appliedOrder'
    );
  }
}

function assertParticipantExactReplayAgreement(
  eventName: MediTraceEventName,
  participantDoc: ParticipantDocument,
  receiptOrder: AppliedOrder,
  eventId: string
): void {
  if (
    eventName === 'ManufacturerAuthorized' &&
    (!participantDoc.isManufacturer ||
      !participantDoc.manufacturerAuthorizedOrder ||
      compareEventOrders(participantDoc.manufacturerAuthorizedOrder, receiptOrder) !== 0)
  ) {
    throw new InconsistentMaterializationStateError(
      eventId,
      'Participant document disagrees with ManufacturerAuthorized at identical appliedOrder'
    );
  }
  if (
    eventName === 'ManufacturerRevoked' &&
    (participantDoc.isManufacturer ||
      !participantDoc.manufacturerRevokedOrder ||
      compareEventOrders(participantDoc.manufacturerRevokedOrder, receiptOrder) !== 0)
  ) {
    throw new InconsistentMaterializationStateError(
      eventId,
      'Participant document disagrees with ManufacturerRevoked at identical appliedOrder'
    );
  }
  if (
    eventName === 'DistributorAuthorized' &&
    (!participantDoc.isDistributor ||
      !participantDoc.distributorAuthorizedOrder ||
      compareEventOrders(participantDoc.distributorAuthorizedOrder, receiptOrder) !== 0)
  ) {
    throw new InconsistentMaterializationStateError(
      eventId,
      'Participant document disagrees with DistributorAuthorized at identical appliedOrder'
    );
  }
  if (
    eventName === 'DistributorRevoked' &&
    (participantDoc.isDistributor ||
      !participantDoc.distributorRevokedOrder ||
      compareEventOrders(participantDoc.distributorRevokedOrder, receiptOrder) !== 0)
  ) {
    throw new InconsistentMaterializationStateError(
      eventId,
      'Participant document disagrees with DistributorRevoked at identical appliedOrder'
    );
  }
}

export function createStateMaterializationEngine(
  deps: MaterializationEngineDeps
): StateMaterializationEngine {
  return {
    materializeEvent: (event, blockTimestampSeconds, options) =>
      materializeEvent(event, blockTimestampSeconds, deps, options)
  };
}
