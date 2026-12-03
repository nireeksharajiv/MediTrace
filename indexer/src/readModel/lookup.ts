/**
 * medicine_lookup: scan-key index for the client application.
 *
 * A scanned GS1 Data Matrix yields a GTIN (AI 01) and a serial number
 * (AI 21). medicine_units is keyed by the on-chain medicineId,
 * keccak256(abi.encode(gtin, serialNumber)), which depends on the exact GTIN
 * string the manufacturer registered (13 or 14 digits). This index maps the
 * normalized scan key to that identity:
 *
 *   medicine_lookup/{gtin14}_{encodeURIComponent(serialNumber)}
 *
 * It holds identity only (no lifecycle or safety state), so it never goes
 * stale as the medicine moves through the supply chain. It is a derived
 * index: readers must always load the medicine_units document it points to
 * and treat a missing unit as "not registered" (for example after a chain
 * reorganization removed the registration).
 */

import { Timestamp } from 'firebase-admin/firestore';
import type { DecodedEvent } from '../events/index.js';
import {
  COLLECTION_MEDICINE_UNITS,
  validateMedicineUnitDocument,
  type MedicineUnitDocument
} from '../materialization/index.js';
import { logWarn } from '../utils/index.js';

export const COLLECTION_MEDICINE_LOOKUP = 'medicine_lookup';

export interface MedicineLookupDocument {
  lookupId: string;
  gtin14: string;
  serialNumber: string;
  /** Primary identity. When ambiguous, all identities are in medicineIds. */
  medicineId: string;
  medicineIds: string[];
  /** True when more than one on-chain registration maps to this scan key. */
  ambiguous: boolean;
  /** GTIN exactly as registered on-chain (input of medicineId). */
  chainGtin: string;
  mfrBatchKey: string;
  globalBatchKey: string;
  chainId: number;
  contractAddress: string;
  updatedAt: Timestamp;
}

export interface ReadModelScope {
  chainId: number;
  contractAddress: string;
}

/**
 * Normalizes a GTIN-8/12/13/14 to 14 digits (GS1 AI 01 form).
 * Returns null for anything that is not a GTIN.
 */
export function normalizeGtin(raw: string): string | null {
  const digits = String(raw ?? '').trim();
  if (!/^\d+$/.test(digits) || ![8, 12, 13, 14].includes(digits.length)) {
    return null;
  }
  return digits.padStart(14, '0');
}

/** True when the last digit is the correct GS1 mod-10 check digit. */
export function hasValidGtinCheckDigit(gtin14: string): boolean {
  if (!/^\d{14}$/.test(gtin14)) return false;
  let sum = 0;
  for (let i = 0; i < 13; i++) {
    sum += Number(gtin14[i]) * (i % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10 === Number(gtin14[13]);
}

/** Document id for a scan key, or null if the GTIN cannot be normalized. */
export function medicineLookupId(gtin: string, serialNumber: string): string | null {
  const gtin14 = normalizeGtin(gtin);
  if (!gtin14 || typeof serialNumber !== 'string' || serialNumber.length === 0) {
    return null;
  }
  return `${gtin14}_${encodeURIComponent(serialNumber)}`;
}

type Db = FirebaseFirestore.Firestore;

/**
 * Adds a medicine unit to the lookup index. Idempotent. If another on-chain
 * registration already maps to the same scan key (for example "890..." and
 * "0890..." with the same serial), the entry is marked ambiguous instead of
 * being overwritten. Returns what happened.
 */
export async function upsertMedicineLookup(
  db: Db,
  unit: MedicineUnitDocument,
  scope: ReadModelScope
): Promise<'CREATED' | 'UNCHANGED' | 'MARKED_AMBIGUOUS' | 'NOT_A_GTIN'> {
  const lookupId = medicineLookupId(unit.gtin, unit.serialNumber);
  if (!lookupId) {
    return 'NOT_A_GTIN';
  }

  const ref = db.collection(COLLECTION_MEDICINE_LOOKUP).doc(lookupId);
  const medicineId = unit.medicineId.toLowerCase();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);

    if (!snap.exists) {
      const doc: MedicineLookupDocument = {
        lookupId,
        gtin14: normalizeGtin(unit.gtin)!,
        serialNumber: unit.serialNumber,
        medicineId,
        medicineIds: [medicineId],
        ambiguous: false,
        chainGtin: unit.gtin,
        mfrBatchKey: unit.mfrBatchKey,
        globalBatchKey: unit.globalBatchKey,
        chainId: scope.chainId,
        contractAddress: scope.contractAddress.toLowerCase(),
        updatedAt: Timestamp.now()
      };
      tx.set(ref, doc as unknown as Record<string, unknown>);
      return 'CREATED';
    }

    const existing = snap.data() as MedicineLookupDocument;
    const known = Array.isArray(existing.medicineIds) ? existing.medicineIds : [existing.medicineId];
    if (known.includes(medicineId)) {
      return 'UNCHANGED';
    }

    tx.set(ref, {
      ...existing,
      medicineIds: [...known, medicineId],
      ambiguous: true,
      updatedAt: Timestamp.now()
    } as unknown as Record<string, unknown>);
    return 'MARKED_AMBIGUOUS';
  });
}

/**
 * Orchestrator read-model projection: indexes each registered unit after
 * MedicineRegistered has been materialized.
 */
export function createReadModelProjector(db: Db, scope: ReadModelScope) {
  return async (event: DecodedEvent): Promise<void> => {
    if (event.eventName !== 'MedicineRegistered') {
      return;
    }

    const medicineId = String((event.args as { medicineId: string }).medicineId).toLowerCase();
    const snap = await db.collection(COLLECTION_MEDICINE_UNITS).doc(medicineId).get();
    if (!snap.exists) {
      // Not expected after a successful materialization; backfill repairs it.
      logWarn('medicine_lookup projection skipped: unit document missing', { medicineId });
      return;
    }

    const unit = validateMedicineUnitDocument(snap.data(), medicineId);
    const result = await upsertMedicineLookup(db, unit, scope);
    if (result === 'MARKED_AMBIGUOUS') {
      logWarn('Scan key maps to more than one registered medicine; marked ambiguous', {
        lookupId: medicineLookupId(unit.gtin, unit.serialNumber),
        medicineId
      });
    }
  };
}

/**
 * Adds every existing medicine unit to the lookup index (for data
 * materialized before the index existed). Idempotent; never deletes.
 */
export async function backfillMedicineLookup(
  db: Db,
  scope: ReadModelScope
): Promise<{ scanned: number; created: number; ambiguous: number; skipped: number }> {
  const result = { scanned: 0, created: 0, ambiguous: 0, skipped: 0 };
  const snapshot = await db.collection(COLLECTION_MEDICINE_UNITS).get();

  for (const doc of snapshot.docs) {
    result.scanned++;
    const unit = validateMedicineUnitDocument(doc.data(), doc.id);
    const outcome = await upsertMedicineLookup(db, unit, scope);
    if (outcome === 'CREATED') result.created++;
    else if (outcome === 'MARKED_AMBIGUOUS') result.ambiguous++;
    else if (outcome === 'NOT_A_GTIN') result.skipped++;
  }

  return result;
}
