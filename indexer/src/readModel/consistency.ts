/**
 * Consistency verifier: compares the Firestore read model with on-chain
 * contract state at one fixed block.
 *
 * The block is the checkpoint's lastIndexedBlock, so the comparison is made
 * against exactly the state the indexer claims to have materialized. All
 * contract reads use eth_call at that block tag. The verifier only reads; it
 * never writes to Firestore or the chain.
 *
 * Checks:
 *   - medicine_units: lifecycle, parties, batch/expiry, unit restrictions and
 *     the effective safety status against getEffectiveSafetyStatus
 *   - batches: quarantine/recall flags against the batch mappings
 *   - participants: roles against manufacturers/distributors
 *   - blockchain_events <-> materialized_event_receipts (both directions)
 *   - every canonical MedicineRegistered event has a medicine_units document
 *   - every medicine unit has a medicine_lookup entry
 */

import { ethers } from 'ethers';
import {
  COLLECTION_BLOCKCHAIN_EVENTS,
  COLLECTION_INDEXER_CHECKPOINTS,
  computeCheckpointId,
  type IndexerCheckpoint
} from '../firestore/index.js';
import {
  COLLECTION_BATCHES,
  COLLECTION_MATERIALIZED_EVENT_RECEIPTS,
  COLLECTION_MEDICINE_UNITS,
  COLLECTION_PARTICIPANTS,
  computeEffectiveSafetyStatus,
  globalBatchDocId,
  mfrBatchDocId,
  validateBatchDocument,
  validateMedicineUnitDocument,
  type BatchDocument,
  type MedicineUnitDocument
} from '../materialization/index.js';
import { executeRpcWithRetry, type RpcClient } from '../rpc/index.js';
import { COLLECTION_MEDICINE_LOOKUP, medicineLookupId, type ReadModelScope } from './lookup.js';

const VIEW_ABI = new ethers.Interface([
  'function getMedicine(string gtin, string serialNumber) view returns (tuple(string gtin, string serialNumber, string batchNumber, string expiryDate, uint8 status, address registeredBy, address dispatchedTo, uint256 registeredAt, uint256 dispatchedAt, uint256 receivedAt))',
  'function getEffectiveSafetyStatus(string gtin, string serialNumber) view returns (uint8 status, string reason)',
  'function unitQuarantined(bytes32) view returns (bool)',
  'function unitRecalled(bytes32) view returns (bool)',
  'function mfrBatchQuarantined(bytes32) view returns (bool)',
  'function mfrBatchRecalled(bytes32) view returns (bool)',
  'function globalBatchQuarantined(bytes32) view returns (bool)',
  'function globalBatchRecalled(bytes32) view returns (bool)',
  'function manufacturers(address) view returns (bool)',
  'function distributors(address) view returns (bool)'
]);

const CHAIN_STATUS = ['None', 'Registered', 'Dispatched', 'Received'] as const;
const CHAIN_SAFETY = ['NORMAL', 'QUARANTINED', 'RECALLED'] as const;

export interface ConsistencyMismatch {
  collection: string;
  documentId: string;
  field: string;
  firestore: unknown;
  chain: unknown;
}

export interface ConsistencyReport {
  ok: boolean;
  checkedAtBlock: number | null;
  /** True if the checkpoint moved while verifying (re-run for a clean result). */
  checkpointAdvanced: boolean;
  checkpointStatus: string | null;
  counts: {
    medicineUnits: number;
    batches: number;
    participants: number;
    canonicalEvents: number;
    receipts: number;
  };
  mismatches: ConsistencyMismatch[];
}

type Db = FirebaseFirestore.Firestore;

function lc(value: string | null | undefined): string | null {
  return value ? value.toLowerCase() : null;
}

export async function verifyAgainstChain(
  db: Db,
  rpcClient: RpcClient,
  scope: ReadModelScope
): Promise<ConsistencyReport> {
  const contractAddress = scope.contractAddress.toLowerCase();
  const checkpointRef = db
    .collection(COLLECTION_INDEXER_CHECKPOINTS)
    .doc(computeCheckpointId(scope.chainId, contractAddress));

  const report: ConsistencyReport = {
    ok: false,
    checkedAtBlock: null,
    checkpointAdvanced: false,
    checkpointStatus: null,
    counts: { medicineUnits: 0, batches: 0, participants: 0, canonicalEvents: 0, receipts: 0 },
    mismatches: []
  };
  const mismatch = (m: ConsistencyMismatch) => report.mismatches.push(m);
  // A document that fails schema validation is reported, not fatal.
  const invalid = (collection: string, documentId: string, err: unknown) =>
    mismatch({
      collection,
      documentId,
      field: 'document',
      firestore: `invalid: ${err instanceof Error ? err.message : String(err)}`,
      chain: null
    });

  const cpSnap = await checkpointRef.get();
  if (!cpSnap.exists) {
    mismatch({
      collection: COLLECTION_INDEXER_CHECKPOINTS,
      documentId: checkpointRef.id,
      field: 'exists',
      firestore: false,
      chain: 'checkpoint expected'
    });
    return report;
  }
  const checkpoint = cpSnap.data() as IndexerCheckpoint;
  const block = checkpoint.lastIndexedBlock;
  report.checkedAtBlock = block;
  report.checkpointStatus = checkpoint.status;

  const call = async (fn: string, args: unknown[]): Promise<ethers.Result> => {
    const data = VIEW_ABI.encodeFunctionData(fn, args);
    const raw = await executeRpcWithRetry(() =>
      rpcClient.provider.call({ to: contractAddress, data, blockTag: block })
    );
    return VIEW_ABI.decodeFunctionResult(fn, raw);
  };

  // ---------- medicine_units ----------
  const unitsSnap = await db.collection(COLLECTION_MEDICINE_UNITS).get();
  const unitIds = new Set<string>();
  const batchDocs = new Map<string, BatchDocument>();

  const batchesSnap = await db.collection(COLLECTION_BATCHES).get();
  for (const doc of batchesSnap.docs) {
    const data = doc.data() as BatchDocument;
    try {
      batchDocs.set(doc.id, validateBatchDocument(data, data.batchKey));
    } catch (err: unknown) {
      invalid(COLLECTION_BATCHES, doc.id, err);
    }
  }

  for (const doc of unitsSnap.docs) {
    report.counts.medicineUnits++;
    unitIds.add(doc.id);
    let unit: MedicineUnitDocument;
    try {
      unit = validateMedicineUnitDocument(doc.data(), doc.id);
    } catch (err: unknown) {
      invalid(COLLECTION_MEDICINE_UNITS, doc.id, err);
      continue;
    }
    const where = (field: string, firestore: unknown, chain: unknown) => {
      if (firestore !== chain) {
        mismatch({ collection: COLLECTION_MEDICINE_UNITS, documentId: doc.id, field, firestore, chain });
      }
    };

    let med: ethers.Result;
    try {
      [med] = await call('getMedicine', [unit.gtin, unit.serialNumber]);
    } catch (err: unknown) {
      mismatch({
        collection: COLLECTION_MEDICINE_UNITS,
        documentId: doc.id,
        field: 'exists',
        firestore: true,
        chain: `getMedicine failed: ${err instanceof Error ? err.message : String(err)}`
      });
      continue;
    }

    const chainStatus = CHAIN_STATUS[Number(med.status)];
    const dispatchedTo = med.dispatchedTo === ethers.ZeroAddress ? null : lc(med.dispatchedTo);
    where('status', unit.status, chainStatus);
    where('registeredBy', lc(unit.registeredBy), lc(med.registeredBy));
    where('batchNumber', unit.batchNumber, med.batchNumber);
    where('expiryDate', unit.expiryDate, med.expiryDate);
    where('dispatchedTo', lc(unit.dispatchedTo), dispatchedTo);
    // The contract does not store a separate receiver: the dispatch recipient receives.
    where('receivedBy', lc(unit.receivedBy), chainStatus === 'Received' ? dispatchedTo : null);

    const [unitQ] = await call('unitQuarantined', [doc.id]);
    const [unitR] = await call('unitRecalled', [doc.id]);
    where('isQuarantined', unit.isQuarantined, unitQ);
    where('isRecalled', unit.isRecalled, unitR);

    const [safetyCode] = await call('getEffectiveSafetyStatus', [unit.gtin, unit.serialNumber]);
    const chainSafety = CHAIN_SAFETY[Number(safetyCode)];
    let firestoreSafety: string;
    try {
      // Timestamp 0: the contract's restriction check has no expiry component.
      firestoreSafety = computeEffectiveSafetyStatus(
        unit,
        batchDocs.get(mfrBatchDocId(unit.mfrBatchKey)) ?? null,
        batchDocs.get(globalBatchDocId(unit.globalBatchKey)) ?? null,
        0
      ).status;
    } catch (err: unknown) {
      firestoreSafety = `UNRESOLVABLE (${err instanceof Error ? err.message : String(err)})`;
    }
    where('effectiveSafety', firestoreSafety, chainSafety);

    const lookupId = medicineLookupId(unit.gtin, unit.serialNumber);
    if (lookupId) {
      const lookupSnap = await db.collection(COLLECTION_MEDICINE_LOOKUP).doc(lookupId).get();
      const lookup = lookupSnap.exists
        ? (lookupSnap.data() as { medicineIds?: string[] })
        : null;
      if (!lookup || !(lookup.medicineIds ?? []).includes(doc.id.toLowerCase())) {
        mismatch({
          collection: COLLECTION_MEDICINE_LOOKUP,
          documentId: lookupId,
          field: 'medicineIds',
          firestore: lookup ? lookup.medicineIds : 'missing',
          chain: doc.id
        });
      }
    }
  }

  // ---------- batches ----------
  for (const [docId, batch] of batchDocs) {
    report.counts.batches++;
    const prefix = batch.batchType === 'MANUFACTURER' ? 'mfrBatch' : 'globalBatch';
    const [q] = await call(`${prefix}Quarantined`, [batch.batchKey]);
    const [r] = await call(`${prefix}Recalled`, [batch.batchKey]);
    if (batch.isQuarantined !== q) {
      mismatch({ collection: COLLECTION_BATCHES, documentId: docId, field: 'isQuarantined', firestore: batch.isQuarantined, chain: q });
    }
    if (batch.isRecalled !== r) {
      mismatch({ collection: COLLECTION_BATCHES, documentId: docId, field: 'isRecalled', firestore: batch.isRecalled, chain: r });
    }
  }

  // ---------- participants ----------
  const participantsSnap = await db.collection(COLLECTION_PARTICIPANTS).get();
  for (const doc of participantsSnap.docs) {
    report.counts.participants++;
    const p = doc.data() as { address: string; isManufacturer: boolean; isDistributor: boolean };
    const [isMfr] = await call('manufacturers', [p.address]);
    const [isDist] = await call('distributors', [p.address]);
    if (p.isManufacturer !== isMfr) {
      mismatch({ collection: COLLECTION_PARTICIPANTS, documentId: doc.id, field: 'isManufacturer', firestore: p.isManufacturer, chain: isMfr });
    }
    if (p.isDistributor !== isDist) {
      mismatch({ collection: COLLECTION_PARTICIPANTS, documentId: doc.id, field: 'isDistributor', firestore: p.isDistributor, chain: isDist });
    }
  }

  // ---------- events <-> receipts ----------
  const inScope = (d: { chainId?: number; contractAddress?: string }) =>
    d.chainId === scope.chainId && lc(d.contractAddress) === contractAddress;

  const eventsSnap = await db.collection(COLLECTION_BLOCKCHAIN_EVENTS).get();
  const canonicalEvents = new Map<string, { eventName: string; args: Record<string, unknown> }>();
  for (const doc of eventsSnap.docs) {
    const e = doc.data() as {
      chainId: number;
      contractAddress: string;
      canonical: boolean;
      blockNumber: number;
      eventName: string;
      args: Record<string, unknown>;
    };
    if (inScope(e) && e.canonical === true && e.blockNumber <= block) {
      canonicalEvents.set(doc.id, { eventName: e.eventName, args: e.args });
    }
  }
  report.counts.canonicalEvents = canonicalEvents.size;

  const receiptsSnap = await db.collection(COLLECTION_MATERIALIZED_EVENT_RECEIPTS).get();
  const receiptIds = new Set<string>();
  for (const doc of receiptsSnap.docs) {
    const r = doc.data() as { chainId: number; contractAddress: string };
    if (!inScope(r)) continue;
    report.counts.receipts++;
    receiptIds.add(doc.id);
    if (!canonicalEvents.has(doc.id)) {
      mismatch({ collection: COLLECTION_MATERIALIZED_EVENT_RECEIPTS, documentId: doc.id, field: 'event', firestore: 'receipt without canonical event', chain: null });
    }
  }

  for (const [eventId, e] of canonicalEvents) {
    if (!receiptIds.has(eventId)) {
      mismatch({ collection: COLLECTION_BLOCKCHAIN_EVENTS, documentId: eventId, field: 'receipt', firestore: 'not materialized', chain: e.eventName });
    }
    if (e.eventName === 'MedicineRegistered') {
      const medicineId = String(e.args.medicineId ?? '').toLowerCase();
      if (!unitIds.has(medicineId)) {
        mismatch({ collection: COLLECTION_MEDICINE_UNITS, documentId: medicineId, field: 'exists', firestore: false, chain: `registered by event ${eventId}` });
      }
    }
  }

  // ---------- freshness ----------
  const after = (await checkpointRef.get()).data() as IndexerCheckpoint | undefined;
  report.checkpointAdvanced = !!after && after.lastIndexedBlock !== block;
  report.ok = report.mismatches.length === 0;
  return report;
}
