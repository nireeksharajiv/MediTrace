/**
 * Reference implementation of the client verification read path.
 *
 * Given what a scan yields (GTIN + serial number), it reads only indexer-
 * materialized documents and the product catalog, and returns one
 * consistent answer. BACKEND_DATA_CONTRACT.md documents the same rules for
 * the Flutter application.
 *
 *   medicine_lookup/{scanKey}         -> medicineId (identity only)
 *   medicine_units/{medicineId}       -> lifecycle + unit restrictions
 *   batches/MFR_{mfrBatchKey}         -> manufacturer-batch restrictions
 *   batches/GLOBAL_{globalBatchKey}   -> global-batch restrictions
 *   medicines/{gtin}                  -> product information only
 *   indexer_checkpoints/{id}          -> freshness of all of the above
 *
 * Authenticity, lifecycle and safety come only from the blockchain-derived
 * collections. The catalog's own "status" field is never used for them.
 */

import { computeCheckpointId, COLLECTION_INDEXER_CHECKPOINTS } from '../firestore/index.js';
import {
  COLLECTION_BATCHES,
  COLLECTION_MEDICINE_UNITS,
  computeEffectiveSafetyStatus,
  globalBatchDocId,
  mfrBatchDocId,
  validateBatchDocument,
  validateMedicineUnitDocument,
  type EffectiveSafetyResult,
  type MedicineLifecycleStatus
} from '../materialization/index.js';
import {
  COLLECTION_MEDICINE_LOOKUP,
  medicineLookupId,
  normalizeGtin,
  type MedicineLookupDocument,
  type ReadModelScope
} from './lookup.js';

export const COLLECTION_PRODUCT_CATALOG = 'medicines';

export type VerificationVerdict =
  /** Registered on-chain; see lifecycle and safety. */
  | 'REGISTERED'
  /** No on-chain registration is indexed for this GTIN + serial. */
  | 'NOT_REGISTERED'
  /** More than one on-chain registration maps to this scan key. */
  | 'AMBIGUOUS'
  /** The GTIN or serial number is not usable. */
  | 'INVALID_INPUT';

export interface MedicineVerification {
  verdict: VerificationVerdict;
  scanKey: string | null;
  medicineId: string | null;
  lifecycle: {
    status: MedicineLifecycleStatus;
    gtin: string;
    serialNumber: string;
    batchNumber: string;
    expiryDate: string;
    expiryTimestamp: number;
    registeredBy: string;
    dispatchedTo: string | null;
    receivedBy: string | null;
  } | null;
  /**
   * Effective safety at evaluatedAtSec, mirroring the contract plus expiry.
   * null for a REGISTERED unit means safety could not be verified (see
   * conflicts); clients must then treat the unit as not safe.
   */
  safety: EffectiveSafetyResult | null;
  /** Product information from the catalog (never used for authenticity). */
  product: Record<string, unknown> | null;
  /** Disagreements found between sources (the chain-derived data wins). */
  conflicts: string[];
  indexer: {
    status: string | null;
    lastIndexedBlock: number | null;
    checkpointTimestampSec: number | null;
    /** True when the indexer is HALTED or RECOVERING: data may be stale. */
    degraded: boolean;
  };
  evaluatedAtSec: number;
}

type Db = FirebaseFirestore.Firestore;

async function readIndexerState(db: Db, scope: ReadModelScope) {
  const snap = await db
    .collection(COLLECTION_INDEXER_CHECKPOINTS)
    .doc(computeCheckpointId(scope.chainId, scope.contractAddress))
    .get();

  if (!snap.exists) {
    return { status: null, lastIndexedBlock: null, checkpointTimestampSec: null, degraded: true };
  }

  const cp = snap.data() as {
    status?: string;
    lastIndexedBlock?: number;
    checkpointTimestamp?: { seconds?: number };
  };

  return {
    status: cp.status ?? null,
    lastIndexedBlock: cp.lastIndexedBlock ?? null,
    checkpointTimestampSec: cp.checkpointTimestamp?.seconds ?? null,
    degraded: cp.status === 'HALTED' || cp.status === 'RECOVERING'
  };
}

async function readCatalog(db: Db, gtin14: string): Promise<Record<string, unknown> | null> {
  // The catalog is keyed by the GTIN as imported (13 or 14 digits).
  const candidates = [gtin14];
  if (gtin14.startsWith('0')) candidates.push(gtin14.slice(1));

  for (const id of candidates) {
    const snap = await db.collection(COLLECTION_PRODUCT_CATALOG).doc(id).get();
    if (snap.exists) {
      return { id, ...(snap.data() as Record<string, unknown>) };
    }
  }
  return null;
}

function catalogConflicts(
  product: Record<string, unknown>,
  lifecycle: NonNullable<MedicineVerification['lifecycle']>
): string[] {
  const conflicts: string[] = [];
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

  const batch = text(product.batchNumber);
  if (batch && batch !== lifecycle.batchNumber) {
    conflicts.push(
      `Catalog batchNumber "${batch}" differs from on-chain batchNumber "${lifecycle.batchNumber}".`
    );
  }

  const expiry = text(product.expiryDate);
  if (expiry && expiry !== lifecycle.expiryDate) {
    conflicts.push(
      `Catalog expiryDate "${expiry}" differs from on-chain expiryDate "${lifecycle.expiryDate}".`
    );
  }

  return conflicts;
}

export async function resolveMedicineVerification(
  db: Db,
  input: { gtin: string; serialNumber: string; nowSec?: number },
  scope: ReadModelScope
): Promise<MedicineVerification> {
  const evaluatedAtSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const indexer = await readIndexerState(db, scope);
  const gtin14 = normalizeGtin(input.gtin);
  const scanKey = medicineLookupId(input.gtin, input.serialNumber);

  const base: MedicineVerification = {
    verdict: 'INVALID_INPUT',
    scanKey,
    medicineId: null,
    lifecycle: null,
    safety: null,
    product: null,
    conflicts: [],
    indexer,
    evaluatedAtSec
  };

  if (!gtin14 || !scanKey) {
    return base;
  }

  base.product = await readCatalog(db, gtin14);

  const lookupSnap = await db.collection(COLLECTION_MEDICINE_LOOKUP).doc(scanKey).get();
  const lookup = lookupSnap.exists ? (lookupSnap.data() as MedicineLookupDocument) : null;

  if (
    !lookup ||
    lookup.chainId !== scope.chainId ||
    lookup.contractAddress !== scope.contractAddress.toLowerCase()
  ) {
    return { ...base, verdict: 'NOT_REGISTERED' };
  }

  if (lookup.ambiguous) {
    return {
      ...base,
      verdict: 'AMBIGUOUS',
      conflicts: [
        `${lookup.medicineIds.length} on-chain registrations map to this GTIN and serial number.`
      ]
    };
  }

  const unitSnap = await db.collection(COLLECTION_MEDICINE_UNITS).doc(lookup.medicineId).get();
  if (!unitSnap.exists) {
    // Derived index entry whose registration is no longer canonical.
    return {
      ...base,
      verdict: 'NOT_REGISTERED',
      conflicts: ['Lookup entry points to a medicine unit that is not (or no longer) indexed.']
    };
  }

  const unit = validateMedicineUnitDocument(unitSnap.data(), lookup.medicineId);
  const [mfrSnap, globalSnap] = await Promise.all([
    db.collection(COLLECTION_BATCHES).doc(mfrBatchDocId(unit.mfrBatchKey)).get(),
    db.collection(COLLECTION_BATCHES).doc(globalBatchDocId(unit.globalBatchKey)).get()
  ]);
  const mfrBatch = mfrSnap.exists ? validateBatchDocument(mfrSnap.data(), unit.mfrBatchKey) : null;
  const globalBatch = globalSnap.exists
    ? validateBatchDocument(globalSnap.data(), unit.globalBatchKey)
    : null;

  const lifecycle = {
    status: unit.status,
    gtin: unit.gtin,
    serialNumber: unit.serialNumber,
    batchNumber: unit.batchNumber,
    expiryDate: unit.expiryDate,
    expiryTimestamp: unit.expiryTimestamp,
    registeredBy: unit.registeredBy,
    dispatchedTo: unit.dispatchedTo,
    receivedBy: unit.receivedBy
  };

  const conflicts: string[] = [];
  if (!mfrBatch || !globalBatch) {
    conflicts.push('A batch document for this unit is missing; batch restrictions could not be checked.');
  }
  if (base.product) {
    conflicts.push(...catalogConflicts(base.product, lifecycle));
  }

  // computeEffectiveSafetyStatus refuses to report NORMAL/EXPIRED without both
  // batch documents and throws on batch identity mismatches. In those cases
  // safety is null: the unit is registered, but it is NOT verified as safe.
  let safety: EffectiveSafetyResult | null = null;
  try {
    safety = computeEffectiveSafetyStatus(unit, mfrBatch, globalBatch, evaluatedAtSec);
  } catch (err: unknown) {
    conflicts.push(
      `Safety could not be determined: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return {
    ...base,
    verdict: 'REGISTERED',
    medicineId: unit.medicineId,
    lifecycle,
    safety,
    conflicts
  };
}
