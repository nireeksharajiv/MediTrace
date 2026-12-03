/**
 * MediTrace Phase 3C — Step 7: Entity-Scoped Staged State Rebuilder & Bounded Atomic Committers
 */

import { createHash } from 'node:crypto';
import { FieldPath, Timestamp } from 'firebase-admin/firestore';
import type { DecodedEvent } from '../events/index.js';
import {
  EVENT_TOPIC_HASHES,
  mediTraceInterface,
  type MediTraceEventName
} from '../contracts/index.js';
import {
  assertPreWriteLeaseUnexpired,
  COLLECTION_BLOCKCHAIN_EVENTS,
  COLLECTION_RECOVERY_JOBS,
  evaluateRecoveryFencingInTx,
  SUBCOLLECTION_ENTITY_STAGES,
  SUBCOLLECTION_WORK_ITEMS,
  validateAndConvertTimestamp,
  type DeterministicOrderCursor,
  type EntityStageDocument,
  type RecoveryFencingToken,
  type RecoveryWorkItem,
  type RecoveryWorkItemKind
} from '../firestore/index.js';
import {
  buildAppliedOrderFromEvent,
  COLLECTION_BATCHES,
  COLLECTION_MATERIALIZED_EVENT_RECEIPTS,
  COLLECTION_MEDICINE_UNITS,
  COLLECTION_PARTICIPANTS,
  compareEventOrders,
  deriveExpectedParticipantRoles,
  deriveGlobalBatchKey,
  deriveMfrBatchKey,
  globalBatchDocId,
  mfrBatchDocId,
  parseExpiryToEndOfDayTimestamp,
  preFetchAndValidateRegistration,
  validateAppliedOrder,
  validateBatchDocument,
  validateIntakeHoldStatus,
  validateMedicineUnitDocument,
  validateParticipantDocument,
  verifyDefectReportedCalldata,
  type AppliedOrder,
  type BatchDocument,
  type BatchType,
  type MedicineUnitDocument,
  type ParticipantDocument,
  type ValidatedMedicineRegistrationData
} from '../materialization/index.js';
import type { RpcClient } from '../rpc/index.js';
import {
  MAX_ATOMIC_SWAP_ENTITIES,
  RecoveryCorruptionError,
  RecoveryLeaseLostError,
  STAGING_RECEIPT_PAGE_SIZE,
  StaleRecoveryLeaseError,
  type RecoveryLeaseHandle
} from './types.js';

export const REBUILD_ENTITY_COLLECTIONS = new Set<string>([
  COLLECTION_PARTICIPANTS,
  COLLECTION_MEDICINE_UNITS,
  COLLECTION_BATCHES
]);

export function computeWorkItemDocId(kind: RecoveryWorkItemKind, targetPath: string): string {
  return createHash('sha256').update(`${kind}:${targetPath}`).digest('hex');
}

export function parseEntityTargetPath(targetPath: string): {
  targetCollection: string;
  targetDocId: string;
} {
  const parts = targetPath.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new RecoveryCorruptionError(`Invalid affected entity targetPath "${targetPath}".`);
  }
  return { targetCollection: parts[0], targetDocId: parts[1] };
}

function reconstructDecodedEvent(
  eventDocId: string,
  raw: Record<string, unknown>
): { decoded: DecodedEvent; timestampSec: number } {
  const rawTs = (raw.timestamp ?? raw.blockTimestamp) as Timestamp;
  if (!rawTs || typeof rawTs.toMillis !== 'function') {
    throw new RecoveryCorruptionError(
      `Canonical event ${eventDocId} is missing a valid timestamp.`
    );
  }
  const timestampSec = Math.floor(rawTs.toMillis() / 1000);

  const eventName = raw.eventName as MediTraceEventName;
  const fragment = mediTraceInterface.getEvent(eventName);
  const decoded: DecodedEvent = {
    eventId: String(raw.eventId),
    chainId: Number(raw.chainId),
    contractAddress: String(raw.contractAddress).toLowerCase(),
    blockNumber: Number(raw.blockNumber),
    blockHash: String(raw.blockHash).toLowerCase(),
    transactionHash: String(raw.transactionHash).toLowerCase(),
    transactionIndex: Number(raw.transactionIndex),
    logIndex: Number(raw.logIndex),
    eventName,
    signature: typeof raw.signature === 'string' ? raw.signature : fragment?.format('sighash') ?? '',
    topic0: typeof raw.topic0 === 'string' ? raw.topic0 : EVENT_TOPIC_HASHES[eventName] ?? '',
    args: (raw.args ?? {}) as DecodedEvent['args'],
    indexedParams: (raw.indexedParams ?? {}) as Record<string, unknown>,
    nonIndexedParams: (raw.nonIndexedParams ?? {}) as Record<string, unknown>,
    entityKeys: Array.isArray(raw.entityKeys) ? (raw.entityKeys as string[]) : []
  };

  return { decoded, timestampSec };
}

function toTimestampFromEventSeconds(
  rawEventTs: string | undefined,
  fallbackBlockTsSec: number
): Timestamp {
  if (rawEventTs !== undefined && rawEventTs !== null && rawEventTs !== '') {
    try {
      return validateAndConvertTimestamp(rawEventTs);
    } catch {
      return validateAndConvertTimestamp(fallbackBlockTsSec);
    }
  }
  return validateAndConvertTimestamp(fallbackBlockTsSec);
}

/**
 * Pure deterministic fold for a single ParticipantDocument across ordered canonical events.
 */
export function applyEventToParticipantState(
  current: ParticipantDocument | null,
  expectedAddress: string,
  decoded: DecodedEvent,
  blockTsSec: number
): ParticipantDocument {
  const normalizedAddr = expectedAddress.toLowerCase();
  const order = buildAppliedOrderFromEvent(decoded);
  const blockTs = validateAndConvertTimestamp(blockTsSec);

  let mfrAuthOrder: AppliedOrder | null = current ? current.manufacturerAuthorizedOrder : null;
  let mfrRevOrder: AppliedOrder | null = current ? current.manufacturerRevokedOrder : null;
  let distAuthOrder: AppliedOrder | null = current ? current.distributorAuthorizedOrder : null;
  let distRevOrder: AppliedOrder | null = current ? current.distributorRevokedOrder : null;

  switch (decoded.eventName) {
    case 'ManufacturerAuthorized':
      mfrAuthOrder = order;
      break;
    case 'ManufacturerRevoked':
      mfrRevOrder = order;
      break;
    case 'DistributorAuthorized':
      distAuthOrder = order;
      break;
    case 'DistributorRevoked':
      distRevOrder = order;
      break;
    default:
      throw new RecoveryCorruptionError(
        `Unexpected event "${decoded.eventName}" when reconstructing participant ${normalizedAddr}.`
      );
  }

  const isManufacturer =
    mfrAuthOrder !== null &&
    (mfrRevOrder === null || compareEventOrders(mfrAuthOrder, mfrRevOrder) > 0);
  const isDistributor =
    distAuthOrder !== null &&
    (distRevOrder === null || compareEventOrders(distAuthOrder, distRevOrder) > 0);
  const roles = deriveExpectedParticipantRoles(isManufacturer, isDistributor);

  const next: ParticipantDocument = {
    address: normalizedAddr,
    isManufacturer,
    isDistributor,
    roles,
    manufacturerAuthorizedOrder: mfrAuthOrder,
    manufacturerRevokedOrder: mfrRevOrder,
    distributorAuthorizedOrder: distAuthOrder,
    distributorRevokedOrder: distRevOrder,
    lastAppliedOrder: order,
    createdAt: current ? current.createdAt : blockTs,
    updatedAt: blockTs
  };

  return validateParticipantDocument(next, normalizedAddr);
}

/**
 * Pure deterministic fold for a single MedicineUnitDocument across ordered canonical events.
 */
export function applyEventToMedicineUnitState(
  current: MedicineUnitDocument | null,
  expectedMedicineId: string,
  decoded: DecodedEvent,
  blockTsSec: number,
  regMeta?: ValidatedMedicineRegistrationData
): MedicineUnitDocument {
  const normalizedId = expectedMedicineId.toLowerCase();
  const order = buildAppliedOrderFromEvent(decoded);
  const blockTs = validateAndConvertTimestamp(blockTsSec);

  if (decoded.eventName === 'MedicineRegistered') {
    const args = (decoded as DecodedEvent<'MedicineRegistered'>).args;
    if (!regMeta) {
      throw new RecoveryCorruptionError(
        `Missing immutable registration metadata for MedicineRegistered event ${decoded.eventId}.`
      );
    }
    const created: MedicineUnitDocument = {
      medicineId: normalizedId,
      gtin: args.gtin,
      serialNumber: args.serialNumber,
      registeredBy: args.manufacturer.toLowerCase(),
      registeredAt: blockTs,
      registeredAtOrder: order,
      batchNumber: regMeta.batchNumber,
      expiryDate: regMeta.expiryDate,
      expiryTimestamp: regMeta.expiryTimestamp,
      mfrBatchKey: regMeta.mfrBatchKey,
      globalBatchKey: regMeta.globalBatchKey,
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
      lastAppliedOrder: order,
      intakeSafetyHold: null,
      createdAt: current ? current.createdAt : blockTs,
      updatedAt: blockTs
    };
    return validateMedicineUnitDocument(created, normalizedId);
  }

  if (!current) {
    throw new RecoveryCorruptionError(
      `Cannot apply "${decoded.eventName}" (${decoded.eventId}) to non-existent MedicineUnit ${normalizedId}.`
    );
  }

  let next: MedicineUnitDocument = { ...current, lastAppliedOrder: order, updatedAt: blockTs };

  switch (decoded.eventName) {
    case 'MedicineDispatched': {
      const args = (decoded as DecodedEvent<'MedicineDispatched'>).args;
      next = {
        ...next,
        status: 'Dispatched',
        dispatchedTo: args.distributor.toLowerCase(),
        dispatchedAt: blockTs,
        dispatchedAtOrder: order
      };
      break;
    }
    case 'MedicineReceived': {
      const args = (decoded as DecodedEvent<'MedicineReceived'>).args;
      next = {
        ...next,
        status: 'Received',
        receivedBy: args.distributor.toLowerCase(),
        receivedAt: blockTs,
        receivedAtOrder: order
      };
      break;
    }
    case 'MedicineReceivedUnderSafetyHold': {
      const args = (decoded as DecodedEvent<'MedicineReceivedUnderSafetyHold'>).args;
      const evTs = toTimestampFromEventSeconds(args.timestamp, blockTsSec);
      const holdStatus = validateIntakeHoldStatus(args.effectiveSafetyStatus);
      next = {
        ...next,
        status: 'Received',
        receivedBy: args.distributor.toLowerCase(),
        receivedAt: blockTs,
        receivedAtOrder: order,
        intakeSafetyHold: {
          occurredUnderHold: true,
          holdStatusAtIntake: holdStatus,
          holdReasonAtIntake: args.reason,
          recordedAt: evTs,
          intakeEventId: decoded.eventId
        }
      };
      break;
    }
    case 'MedicineQuarantined': {
      const args = (decoded as DecodedEvent<'MedicineQuarantined'>).args;
      const evTs = toTimestampFromEventSeconds(args.timestamp, blockTsSec);
      next = {
        ...next,
        isQuarantined: true,
        quarantineReason: args.reason,
        quarantinedBy: args.initiator.toLowerCase(),
        quarantinedAt: evTs,
        quarantineLiftReason: null,
        quarantineLiftedAt: null
      };
      break;
    }
    case 'MedicineQuarantineLifted': {
      const args = (decoded as DecodedEvent<'MedicineQuarantineLifted'>).args;
      const evTs = toTimestampFromEventSeconds(args.timestamp, blockTsSec);
      next = {
        ...next,
        isQuarantined: false,
        quarantineReason: null,
        quarantineLiftReason: args.reason,
        quarantineLiftedAt: evTs
      };
      break;
    }
    case 'MedicineRecalled': {
      const args = (decoded as DecodedEvent<'MedicineRecalled'>).args;
      const evTs = toTimestampFromEventSeconds(args.timestamp, blockTsSec);
      next = {
        ...next,
        isRecalled: true,
        recallReason: args.reason,
        recalledBy: args.initiator.toLowerCase(),
        recalledAt: evTs
      };
      break;
    }
    default:
      throw new RecoveryCorruptionError(
        `Unexpected event "${decoded.eventName}" when reconstructing medicine unit ${normalizedId}.`
      );
  }

  return validateMedicineUnitDocument(next, normalizedId);
}

/**
 * Pure deterministic fold for a single BatchDocument across ordered canonical events.
 */
export function applyEventToBatchState(
  current: BatchDocument | null,
  targetDocId: string,
  decoded: DecodedEvent,
  blockTsSec: number,
  counters: { unitCountAcc: number; defectReportCountAcc: number },
  resolvedMeta?: { batchNumber: string; manufacturer: string | null }
): { batch: BatchDocument; unitCountAcc: number; defectReportCountAcc: number } {
  const order = buildAppliedOrderFromEvent(decoded);
  const blockTs = validateAndConvertTimestamp(blockTsSec);

  const isMfrTarget = targetDocId.startsWith('MFR_');
  const expectedBatchType: BatchType = isMfrTarget ? 'MANUFACTURER' : 'GLOBAL';

  let batchKey: string;
  let gtin: string;
  let batchNumber: string;
  let manufacturer: string | null;
  let isQuarantined = current ? current.isQuarantined : false;
  let quarantineReason = current ? current.quarantineReason : null;
  let quarantineLiftReason = current ? current.quarantineLiftReason : null;
  let isRecalled = current ? current.isRecalled : false;
  let recallReason = current ? current.recallReason : null;
  let unitCountAcc = counters.unitCountAcc;
  let defectReportCountAcc = counters.defectReportCountAcc;

  switch (decoded.eventName) {
    case 'MedicineRegistered': {
      const args = (decoded as DecodedEvent<'MedicineRegistered'>).args;
      if (!resolvedMeta) {
        throw new RecoveryCorruptionError(
          `Missing batch metadata for MedicineRegistered event ${decoded.eventId}.`
        );
      }
      gtin = args.gtin;
      batchNumber = resolvedMeta.batchNumber;
      manufacturer = isMfrTarget ? args.manufacturer.toLowerCase() : null;
      batchKey = isMfrTarget
        ? deriveMfrBatchKey(args.manufacturer, gtin, batchNumber)
        : deriveGlobalBatchKey(gtin, batchNumber);
      unitCountAcc += 1;
      break;
    }
    case 'DefectReported': {
      const args = (decoded as DecodedEvent<'DefectReported'>).args;
      if (!isMfrTarget) {
        throw new RecoveryCorruptionError(
          `Unexpected DefectReported event ${decoded.eventId} targeting GLOBAL batch ${targetDocId}.`
        );
      }
      if (!resolvedMeta || !resolvedMeta.manufacturer) {
        throw new RecoveryCorruptionError(
          `Missing manufacturer metadata for DefectReported event ${decoded.eventId}.`
        );
      }
      gtin = args.gtin;
      batchNumber = args.batchNumber;
      manufacturer = resolvedMeta.manufacturer.toLowerCase();
      batchKey = args.mfrBatchKey.toLowerCase();
      defectReportCountAcc += 1;
      break;
    }
    case 'MfrBatchQuarantined': {
      const args = (decoded as DecodedEvent<'MfrBatchQuarantined'>).args;
      gtin = args.gtin;
      batchNumber = args.batchNumber;
      manufacturer = args.manufacturer.toLowerCase();
      batchKey = args.mfrBatchKey.toLowerCase();
      isQuarantined = true;
      quarantineReason = args.reason;
      quarantineLiftReason = null;
      break;
    }
    case 'MfrBatchQuarantineLifted': {
      const args = (decoded as DecodedEvent<'MfrBatchQuarantineLifted'>).args;
      gtin = args.gtin;
      batchNumber = args.batchNumber;
      manufacturer = args.manufacturer.toLowerCase();
      batchKey = args.mfrBatchKey.toLowerCase();
      isQuarantined = false;
      quarantineReason = null;
      quarantineLiftReason = args.reason;
      break;
    }
    case 'MfrBatchRecalled': {
      const args = (decoded as DecodedEvent<'MfrBatchRecalled'>).args;
      gtin = args.gtin;
      batchNumber = args.batchNumber;
      manufacturer = args.manufacturer.toLowerCase();
      batchKey = args.mfrBatchKey.toLowerCase();
      isRecalled = true;
      recallReason = args.reason;
      break;
    }
    case 'GlobalBatchQuarantined': {
      const args = (decoded as DecodedEvent<'GlobalBatchQuarantined'>).args;
      gtin = args.gtin;
      batchNumber = args.batchNumber;
      manufacturer = null;
      batchKey = args.globalBatchKey.toLowerCase();
      isQuarantined = true;
      quarantineReason = args.reason;
      quarantineLiftReason = null;
      break;
    }
    case 'GlobalBatchQuarantineLifted': {
      const args = (decoded as DecodedEvent<'GlobalBatchQuarantineLifted'>).args;
      gtin = args.gtin;
      batchNumber = args.batchNumber;
      manufacturer = null;
      batchKey = args.globalBatchKey.toLowerCase();
      isQuarantined = false;
      quarantineReason = null;
      quarantineLiftReason = args.reason;
      break;
    }
    case 'GlobalBatchRecalled': {
      const args = (decoded as DecodedEvent<'GlobalBatchRecalled'>).args;
      gtin = args.gtin;
      batchNumber = args.batchNumber;
      manufacturer = null;
      batchKey = args.globalBatchKey.toLowerCase();
      isRecalled = true;
      recallReason = args.reason;
      break;
    }
    default:
      throw new RecoveryCorruptionError(
        `Unexpected event "${decoded.eventName}" when reconstructing batch ${targetDocId}.`
      );
  }

  const expectedDocId =
    expectedBatchType === 'MANUFACTURER' ? mfrBatchDocId(batchKey) : globalBatchDocId(batchKey);
  if (expectedDocId !== targetDocId) {
    throw new RecoveryCorruptionError(
      `Computed batch document ID "${expectedDocId}" does not match target "${targetDocId}".`
    );
  }

  const safetyStatus: BatchDocument['safetyStatus'] = isRecalled
    ? 'RECALLED'
    : isQuarantined
      ? 'QUARANTINED'
      : 'NORMAL';

  const next: BatchDocument = {
    batchKey,
    batchType: expectedBatchType,
    gtin,
    batchNumber,
    manufacturer,
    isQuarantined,
    quarantineReason,
    quarantineLiftReason,
    isRecalled,
    recallReason,
    safetyStatus,
    unitCount: unitCountAcc,
    defectReportCount: defectReportCountAcc,
    lastAppliedOrder: order,
    createdAt: current ? current.createdAt : blockTs,
    updatedAt: blockTs
  };

  return {
    batch: validateBatchDocument(next, batchKey),
    unitCountAcc,
    defectReportCountAcc
  };
}

/**
 * Resolves immutable MedicineRegistered / DefectReported enrichment metadata outside Firestore transactions.
 * Reuses base snapshot fallback only if identical immutable identity fields exist and RPC fails / archive missing.
 */
async function resolveEventEnrichmentForRebuild(params: {
  decoded: DecodedEvent;
  blockTsSec: number;
  targetCollection: string;
  targetDocId: string;
  baseUnitSnapshot: Record<string, unknown> | null;
  rpcClient: RpcClient;
  contractAddress: string;
  regCache: Map<string, ValidatedMedicineRegistrationData>;
  defectMfrCache: Map<string, string>;
}): Promise<{
  regMeta?: ValidatedMedicineRegistrationData;
  batchMeta?: { batchNumber: string; manufacturer: string | null };
}> {
  const {
    decoded,
    blockTsSec,
    targetCollection,
    targetDocId,
    baseUnitSnapshot,
    rpcClient,
    contractAddress,
    regCache,
    defectMfrCache
  } = params;

  if (decoded.eventName === 'MedicineRegistered') {
    const regEvent = decoded as DecodedEvent<'MedicineRegistered'>;
    let regMeta = regCache.get(decoded.eventId);

    if (!regMeta) {
      try {
        regMeta = await preFetchAndValidateRegistration(
          rpcClient,
          contractAddress,
          regEvent,
          blockTsSec
        );
      } catch (err) {
        // Check if base snapshot came from the exact same immutable registration entity
        if (
          targetCollection === COLLECTION_MEDICINE_UNITS &&
          baseUnitSnapshot &&
          typeof baseUnitSnapshot.batchNumber === 'string' &&
          typeof baseUnitSnapshot.expiryDate === 'string' &&
          typeof baseUnitSnapshot.registeredBy === 'string' &&
          baseUnitSnapshot.registeredBy.toLowerCase() === regEvent.args.manufacturer.toLowerCase() &&
          baseUnitSnapshot.gtin === regEvent.args.gtin &&
          baseUnitSnapshot.serialNumber === regEvent.args.serialNumber
        ) {
          const batchNumber = baseUnitSnapshot.batchNumber;
          const expiryDate = baseUnitSnapshot.expiryDate;
          regMeta = {
            gtin: regEvent.args.gtin,
            serialNumber: regEvent.args.serialNumber,
            batchNumber,
            expiryDate,
            expiryTimestamp: parseExpiryToEndOfDayTimestamp(expiryDate),
            registeredBy: regEvent.args.manufacturer.toLowerCase(),
            mfrBatchKey: deriveMfrBatchKey(regEvent.args.manufacturer, regEvent.args.gtin, batchNumber),
            globalBatchKey: deriveGlobalBatchKey(regEvent.args.gtin, batchNumber),
            registeredAt: blockTsSec
          };
        } else if (
          targetCollection === COLLECTION_BATCHES &&
          baseUnitSnapshot &&
          typeof baseUnitSnapshot.batchNumber === 'string' &&
          typeof baseUnitSnapshot.batchKey === 'string'
        ) {
          const batchNumber = baseUnitSnapshot.batchNumber;
          return {
            batchMeta: {
              batchNumber,
              manufacturer: targetDocId.startsWith('MFR_')
                ? regEvent.args.manufacturer.toLowerCase()
                : null
            }
          };
        } else {
          throw err;
        }
      }
      regCache.set(decoded.eventId, regMeta);
    }

    return {
      regMeta,
      batchMeta: {
        batchNumber: regMeta.batchNumber,
        manufacturer: targetDocId.startsWith('MFR_') ? regMeta.registeredBy : null
      }
    };
  }

  if (decoded.eventName === 'DefectReported') {
    const defEvent = decoded as DecodedEvent<'DefectReported'>;
    let manufacturer = defectMfrCache.get(decoded.eventId);
    if (!manufacturer) {
      if (
        targetCollection === COLLECTION_BATCHES &&
        baseUnitSnapshot &&
        typeof baseUnitSnapshot.manufacturer === 'string' &&
        typeof baseUnitSnapshot.batchKey === 'string' &&
        baseUnitSnapshot.batchKey.toLowerCase() === defEvent.args.mfrBatchKey.toLowerCase()
      ) {
        manufacturer = baseUnitSnapshot.manufacturer.toLowerCase();
      } else {
        const verified = await verifyDefectReportedCalldata(rpcClient, contractAddress, defEvent);
        manufacturer = verified.manufacturer.toLowerCase();
      }
      defectMfrCache.set(decoded.eventId, manufacturer);
    }
    return {
      batchMeta: {
        batchNumber: defEvent.args.batchNumber,
        manufacturer
      }
    };
  }

  return {};
}

function throwIfRecoveryFencingError(err: unknown): never {
  const name = err instanceof Error ? err.name : '';
  if (name === 'LeaseFencingError') {
    throw new RecoveryLeaseLostError(
      err instanceof Error ? err.message : 'Recovery transaction fenced.',
      err
    );
  }
  throw err;
}

/**
 * Reconstructs one REBUILD_ENTITY work item across bounded paginated Firestore transactions
 * strictly in EntityStageDocument without mutating any live consumer entity document.
 */
export async function stageEntityRebuild(params: {
  db: FirebaseFirestore.Firestore;
  checkpointId: string;
  jobId: string;
  workItem: RecoveryWorkItem;
  commonAncestorBlock: number;
  chainId: number;
  contractAddress: string;
  rpcClient: RpcClient;
  safetyMarginMs: number;
  nowMs: () => number;
  ensureLeaseValid: () => Promise<RecoveryLeaseHandle>;
  regCache: Map<string, ValidatedMedicineRegistrationData>;
  defectMfrCache: Map<string, string>;
}): Promise<RecoveryLeaseHandle> {
  const {
    db,
    checkpointId,
    jobId,
    workItem,
    commonAncestorBlock,
    chainId,
    contractAddress,
    rpcClient,
    safetyMarginMs,
    nowMs,
    ensureLeaseValid,
    regCache,
    defectMfrCache
  } = params;

  const normalizedContract = contractAddress.toLowerCase();
  const cpRef = db.collection('indexer_checkpoints').doc(checkpointId);
  const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(jobId);
  const workItemRef = jobRef.collection(SUBCOLLECTION_WORK_ITEMS).doc(workItem.workItemId);
  const stageRef = jobRef.collection(SUBCOLLECTION_ENTITY_STAGES).doc(workItem.workItemId);
  const liveEntityRef = db.collection(workItem.targetCollection).doc(workItem.targetDocId);

  let currentLease = await ensureLeaseValid();

  while (true) {
    currentLease = await ensureLeaseValid();

    const existingStageSnap = await stageRef.get();
    const existingStage = existingStageSnap.exists
      ? (existingStageSnap.data() as EntityStageDocument)
      : null;

    if (existingStage?.stagingComplete) {
      return currentLease;
    }

    let baseUnitSnapshot: Record<string, unknown> | null = existingStage?.baseUnitSnapshot ?? null;
    if (!existingStage) {
      const liveSnap = await liveEntityRef.get();
      baseUnitSnapshot = liveSnap.exists
        ? ({ ...(liveSnap.data() as Record<string, unknown>) })
        : null;
    }

    // Build deterministic 4-field query for surviving receipts <= commonAncestorBlock
    let query: FirebaseFirestore.Query = db
      .collection(COLLECTION_MATERIALIZED_EVENT_RECEIPTS)
      .where('chainId', '==', chainId)
      .where('contractAddress', '==', normalizedContract)
      .where('affectedDocumentIds', 'array-contains', workItem.targetPath)
      .where('blockNumber', '<=', commonAncestorBlock)
      .orderBy('blockNumber', 'asc')
      .orderBy('transactionIndex', 'asc')
      .orderBy('logIndex', 'asc')
      .orderBy(FieldPath.documentId(), 'asc');

    const startCursor = existingStage?.receiptCursor ?? null;
    if (startCursor) {
      query = query.startAfter(
        startCursor.blockNumber,
        startCursor.transactionIndex,
        startCursor.logIndex,
        startCursor.eventId
      );
    }

    const pageSnap = await query.limit(STAGING_RECEIPT_PAGE_SIZE).get();
    const receiptDocs = pageSnap.docs;

    // Fetch all corresponding canonical events outside the Firestore transaction
    const loadedEvents: Array<{
      cursor: DeterministicOrderCursor;
      decoded: DecodedEvent;
      timestampSec: number;
    }> = [];

    if (receiptDocs.length > 0) {
      const eventRefs = receiptDocs.map((rDoc) =>
        db.collection(COLLECTION_BLOCKCHAIN_EVENTS).doc(rDoc.id)
      );
      const eventSnaps = await db.getAll(...eventRefs);

      for (let i = 0; i < receiptDocs.length; i++) {
        const rDoc = receiptDocs[i]!;
        const rData = rDoc.data() as Record<string, unknown>;
        const evSnap = eventSnaps[i];

        if (!evSnap || !evSnap.exists) {
          throw new RecoveryCorruptionError(
            `Surviving receipt ${rDoc.id} (block <= ${commonAncestorBlock}) references missing blockchain_events document.`
          );
        }
        const evData = evSnap.data() as Record<string, unknown>;
        if (evData.canonical !== true) {
          throw new RecoveryCorruptionError(
            `Surviving receipt ${rDoc.id} at block <= ${commonAncestorBlock} points to non-canonical event.`
          );
        }

        const { decoded, timestampSec } = reconstructDecodedEvent(evSnap.id, evData);
        const appliedOrder = validateAppliedOrder(
          {
            blockNumber: rData.blockNumber,
            transactionIndex: rData.transactionIndex,
            logIndex: rData.logIndex,
            eventId: rDoc.id
          },
          `receipt(${rDoc.id})`
        );
        if (
          appliedOrder.blockNumber !== decoded.blockNumber ||
          appliedOrder.transactionIndex !== decoded.transactionIndex ||
          appliedOrder.logIndex !== decoded.logIndex
        ) {
          throw new RecoveryCorruptionError(
            `Receipt ${rDoc.id} ordering coordinates disagree with canonical event.`
          );
        }

        loadedEvents.push({
          cursor: {
            blockNumber: decoded.blockNumber,
            transactionIndex: decoded.transactionIndex,
            logIndex: decoded.logIndex,
            eventId: decoded.eventId
          },
          decoded,
          timestampSec
        });
      }
    }

    // Pre-resolve all outside-tx RPC/calldata metadata before atomic page commit
    const enrichments: Array<{
      regMeta?: ValidatedMedicineRegistrationData;
      batchMeta?: { batchNumber: string; manufacturer: string | null };
    }> = [];
    for (const item of loadedEvents) {
      const enrichment = await resolveEventEnrichmentForRebuild({
        decoded: item.decoded,
        blockTsSec: item.timestampSec,
        targetCollection: workItem.targetCollection,
        targetDocId: workItem.targetDocId,
        baseUnitSnapshot,
        rpcClient,
        contractAddress: normalizedContract,
        regCache,
        defectMfrCache
      });
      enrichments.push(enrichment);
    }

    currentLease = await ensureLeaseValid();

    const fencing: RecoveryFencingToken = {
      checkpointId,
      jobId,
      expectedVersion: currentLease.checkpointVersion,
      leaseOwnerId: currentLease.workerId,
      safetyMarginMs,
      nowMs
    };

    let stagingCompletedNow = false;
    try {
      await db.runTransaction(async (tx) => {
        const [cpSnap, jobSnap, wiSnap, stageSnap] = await Promise.all([
          tx.get(cpRef),
          tx.get(jobRef),
          tx.get(workItemRef),
          tx.get(stageRef)
        ]);

        const leaseWindow = evaluateRecoveryFencingInTx(cpSnap, jobSnap, fencing, [wiSnap]);
        if (!wiSnap.exists) {
          throw new RecoveryCorruptionError(
            `Missing RecoveryWorkItem(${workItem.workItemId}) during staging.`
          );
        }

        const txStage = stageSnap.exists
          ? (stageSnap.data() as EntityStageDocument)
          : null;

        if (txStage?.stagingComplete) {
          stagingCompletedNow = true;
          return;
        }

        // Verify transactional cursor matches our read page cursor to remain retry-safe
        const txCursor = txStage?.receiptCursor ?? null;
        const expectedCursorId = startCursor?.eventId ?? null;
        if ((txCursor?.eventId ?? null) !== expectedCursorId) {
          return;
        }

        let workingState: Record<string, unknown> | null = txStage
          ? (txStage.workingState ? { ...txStage.workingState } : null)
          : null;
        let unitCountAcc = txStage ? txStage.unitCountAcc : 0;
        let defectReportCountAcc = txStage ? txStage.defectReportCountAcc : 0;
        let hasAnySurvivingEvent = txStage ? txStage.hasAnySurvivingEvent : false;
        let nextCursor = txCursor;

        for (let i = 0; i < loadedEvents.length; i++) {
          const { decoded, timestampSec, cursor } = loadedEvents[i]!;
          const enrichment = enrichments[i]!;
          hasAnySurvivingEvent = true;

          if (workItem.targetCollection === COLLECTION_PARTICIPANTS) {
            const folded = applyEventToParticipantState(
              workingState as unknown as ParticipantDocument | null,
              workItem.targetDocId,
              decoded,
              timestampSec
            );
            workingState = folded as unknown as Record<string, unknown>;
          } else if (workItem.targetCollection === COLLECTION_MEDICINE_UNITS) {
            const folded = applyEventToMedicineUnitState(
              workingState as unknown as MedicineUnitDocument | null,
              workItem.targetDocId,
              decoded,
              timestampSec,
              enrichment.regMeta
            );
            workingState = folded as unknown as Record<string, unknown>;
          } else if (workItem.targetCollection === COLLECTION_BATCHES) {
            const folded = applyEventToBatchState(
              workingState as unknown as BatchDocument | null,
              workItem.targetDocId,
              decoded,
              timestampSec,
              { unitCountAcc, defectReportCountAcc },
              enrichment.batchMeta
            );
            workingState = folded.batch as unknown as Record<string, unknown>;
            unitCountAcc = folded.unitCountAcc;
            defectReportCountAcc = folded.defectReportCountAcc;
          } else {
            throw new RecoveryCorruptionError(
              `Unsupported REBUILD_ENTITY collection "${workItem.targetCollection}".`
            );
          }

          nextCursor = cursor;
        }

        const isLastPage = receiptDocs.length < STAGING_RECEIPT_PAGE_SIZE;
        const writeNow = Timestamp.fromMillis(nowMs());
        const nextStageDoc: EntityStageDocument = {
          stageId: workItem.workItemId,
          targetCollection: workItem.targetCollection,
          targetDocId: workItem.targetDocId,
          targetPath: workItem.targetPath,
          receiptCursor: nextCursor,
          baseUnitSnapshot,
          workingState,
          unitCountAcc,
          defectReportCountAcc,
          hasAnySurvivingEvent,
          stagingComplete: isLastPage,
          updatedAt: writeNow
        };

        assertPreWriteLeaseUnexpired(leaseWindow);
        tx.set(stageRef, nextStageDoc);
        if (isLastPage) {
          const wiData = wiSnap.data() as RecoveryWorkItem;
          tx.set(workItemRef, {
            ...wiData,
            status: 'STAGED',
            updatedAt: writeNow
          });
          stagingCompletedNow = true;
        }
      });
    } catch (err: unknown) {
      throwIfRecoveryFencingError(err);
    }

    if (stagingCompletedNow) {
      return currentLease;
    }
  }
}

/**
 * Atomically applies up to MAX_ATOMIC_SWAP_ENTITIES (60) staged entities into live collections
 * and deletes entities that have zero surviving canonical receipts <= A.
 * Reads happen strictly before writes; consumer-facing checkpoint remains RECOVERING.
 */
export async function commitStagedEntitiesBatch(params: {
  db: FirebaseFirestore.Firestore;
  checkpointId: string;
  jobId: string;
  workItems: RecoveryWorkItem[];
  lease: RecoveryLeaseHandle;
  safetyMarginMs: number;
  nowMs: () => number;
}): Promise<{ committedCount: number; deletedCount: number }> {
  const { db, checkpointId, jobId, workItems, lease, safetyMarginMs, nowMs } = params;
  if (workItems.length === 0) {
    return { committedCount: 0, deletedCount: 0 };
  }
  if (workItems.length > MAX_ATOMIC_SWAP_ENTITIES) {
    throw new RecoveryCorruptionError(
      `commitStagedEntitiesBatch received ${workItems.length} items exceeding MAX_ATOMIC_SWAP_ENTITIES=${MAX_ATOMIC_SWAP_ENTITIES}.`
    );
  }

  const cpRef = db.collection('indexer_checkpoints').doc(checkpointId);
  const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(jobId);

  const fencing: RecoveryFencingToken = {
    checkpointId,
    jobId,
    expectedVersion: lease.checkpointVersion,
    leaseOwnerId: lease.workerId,
    safetyMarginMs,
    nowMs
  };

  let committedCount = 0;
  let deletedCount = 0;

  try {
    await db.runTransaction(async (tx) => {
      const workItemRefs = workItems.map((wi) =>
        jobRef.collection(SUBCOLLECTION_WORK_ITEMS).doc(wi.workItemId)
      );
      const stageRefs = workItems.map((wi) =>
        jobRef.collection(SUBCOLLECTION_ENTITY_STAGES).doc(wi.workItemId)
      );

      const [cpSnap, jobSnap, ...restSnaps] = await Promise.all([
        tx.get(cpRef),
        tx.get(jobRef),
        ...workItemRefs.map((r) => tx.get(r)),
        ...stageRefs.map((r) => tx.get(r))
      ]);

      const wiSnaps = restSnaps.slice(0, workItems.length);
      const stageSnaps = restSnaps.slice(workItems.length);

      const leaseWindow = evaluateRecoveryFencingInTx(
        cpSnap,
        jobSnap,
        fencing,
        [...wiSnaps, ...stageSnaps]
      );

      const writes: Array<() => void> = [];
      const writeNow = Timestamp.fromMillis(nowMs());
      let newlyCompleted = 0;

      for (let i = 0; i < workItems.length; i++) {
        const wiItem = workItems[i]!;
        const wiSnap = wiSnaps[i];
        const stageSnap = stageSnaps[i];
        if (!wiSnap?.exists) {
          throw new RecoveryCorruptionError(
            `Missing RecoveryWorkItem(${wiItem.workItemId}) during swap batch.`
          );
        }
        if (!stageSnap?.exists) {
          throw new RecoveryCorruptionError(
            `Missing EntityStage(${wiItem.workItemId}) during swap batch.`
          );
        }
        const wiData = wiSnap.data() as RecoveryWorkItem;
        const stageData = stageSnap.data() as EntityStageDocument;

        if (!stageData.stagingComplete) {
          throw new StaleRecoveryLeaseError(
            `EntityStage(${wiData.workItemId}) is not marked stagingComplete.`
          );
        }
        if (wiData.status === 'COMPLETED') {
          continue;
        }

        const liveRef = db.collection(wiData.targetCollection).doc(wiData.targetDocId);
        if (stageData.hasAnySurvivingEvent && stageData.workingState) {
          const payload = { ...stageData.workingState };
          writes.push(() => tx.set(liveRef, payload));
          committedCount++;
        } else {
          writes.push(() => tx.delete(liveRef));
          deletedCount++;
        }

        const wiRef = workItemRefs[i]!;
        writes.push(() =>
          tx.set(wiRef, {
            ...wiData,
            status: 'COMPLETED',
            updatedAt: writeNow
          })
        );
        newlyCompleted++;
      }

      if (newlyCompleted > 0) {
        const jobData = jobSnap.data() as Record<string, unknown>;
        const prevCompleted =
          typeof jobData.completedWorkItems === 'number' ? jobData.completedWorkItems : 0;
        writes.push(() =>
          tx.set(jobRef, {
            ...jobData,
            completedWorkItems: prevCompleted + newlyCompleted,
            updatedAt: writeNow
          })
        );
      }

      assertPreWriteLeaseUnexpired(leaseWindow);
      for (const applyWrite of writes) {
        applyWrite();
      }
    });
  } catch (err: unknown) {
    throwIfRecoveryFencingError(err);
  }

  return { committedCount, deletedCount };
}

/**
 * Atomically deletes up to MAX_ATOMIC_SWAP_ENTITIES (60) orphaned immutable entities
 * (defect_reports, transfer_authorizations), double-checking that zero surviving receipts <= A
 * still reference each entity before deleting.
 */
export async function commitDeleteImmutableEntitiesBatch(params: {
  db: FirebaseFirestore.Firestore;
  checkpointId: string;
  jobId: string;
  chainId: number;
  contractAddress: string;
  commonAncestorBlock: number;
  workItems: RecoveryWorkItem[];
  lease: RecoveryLeaseHandle;
  safetyMarginMs: number;
  nowMs: () => number;
}): Promise<number> {
  const {
    db,
    checkpointId,
    jobId,
    chainId,
    contractAddress,
    commonAncestorBlock,
    workItems,
    lease,
    safetyMarginMs,
    nowMs
  } = params;
  if (workItems.length === 0) {
    return 0;
  }
  if (workItems.length > MAX_ATOMIC_SWAP_ENTITIES) {
    throw new RecoveryCorruptionError(
      `commitDeleteImmutableEntitiesBatch received ${workItems.length} items exceeding MAX_ATOMIC_SWAP_ENTITIES=${MAX_ATOMIC_SWAP_ENTITIES}.`
    );
  }

  const normalizedContract = contractAddress.toLowerCase();
  const cpRef = db.collection('indexer_checkpoints').doc(checkpointId);
  const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(jobId);

  const fencing: RecoveryFencingToken = {
    checkpointId,
    jobId,
    expectedVersion: lease.checkpointVersion,
    leaseOwnerId: lease.workerId,
    safetyMarginMs,
    nowMs
  };

  let deletedCount = 0;

  try {
    await db.runTransaction(async (tx) => {
      const workItemRefs = workItems.map((wi) =>
        jobRef.collection(SUBCOLLECTION_WORK_ITEMS).doc(wi.workItemId)
      );
      const survivingQueries = workItems.map((wi) =>
        db
          .collection(COLLECTION_MATERIALIZED_EVENT_RECEIPTS)
          .where('chainId', '==', chainId)
          .where('contractAddress', '==', normalizedContract)
          .where('affectedDocumentIds', 'array-contains', wi.targetPath)
          .where('blockNumber', '<=', commonAncestorBlock)
          .limit(1)
      );

      const [cpSnap, jobSnap, ...rest] = await Promise.all([
        tx.get(cpRef),
        tx.get(jobRef),
        ...workItemRefs.map((r) => tx.get(r)),
        ...survivingQueries.map((q) => tx.get(q))
      ]);

      const wiSnaps = rest.slice(0, workItems.length) as FirebaseFirestore.DocumentSnapshot[];
      const survSnaps = rest.slice(workItems.length) as FirebaseFirestore.QuerySnapshot[];

      const leaseWindow = evaluateRecoveryFencingInTx(
        cpSnap,
        jobSnap,
        fencing,
        wiSnaps
      );

      const writes: Array<() => void> = [];
      const writeNow = Timestamp.fromMillis(nowMs());
      let newlyCompleted = 0;

      for (let i = 0; i < workItems.length; i++) {
        const wiItem = workItems[i]!;
        const wiSnap = wiSnaps[i];
        const survSnap = survSnaps[i];
        if (!wiSnap?.exists) {
          throw new RecoveryCorruptionError(
            `Missing RecoveryWorkItem(${wiItem.workItemId}) during immutable delete.`
          );
        }
        const wiData = wiSnap.data() as RecoveryWorkItem;
        if (wiData.status === 'COMPLETED') {
          continue;
        }

        // Safety invariant: never delete an immutable entity if any surviving receipt <= A owns it
        if (!survSnap || survSnap.empty) {
          const liveRef = db.collection(wiData.targetCollection).doc(wiData.targetDocId);
          writes.push(() => tx.delete(liveRef));
          deletedCount++;
        }

        const wiRef = workItemRefs[i]!;
        writes.push(() =>
          tx.set(wiRef, {
            ...wiData,
            status: 'COMPLETED',
            updatedAt: writeNow
          })
        );
        newlyCompleted++;
      }

      if (newlyCompleted > 0) {
        const jobData = jobSnap.data() as Record<string, unknown>;
        const prevCompleted =
          typeof jobData.completedWorkItems === 'number' ? jobData.completedWorkItems : 0;
        writes.push(() =>
          tx.set(jobRef, {
            ...jobData,
            completedWorkItems: prevCompleted + newlyCompleted,
            updatedAt: writeNow
          })
        );
      }

      assertPreWriteLeaseUnexpired(leaseWindow);
      for (const applyWrite of writes) {
        applyWrite();
      }
    });
  } catch (err: unknown) {
    throwIfRecoveryFencingError(err);
  }

  return deletedCount;
}
