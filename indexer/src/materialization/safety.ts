/**
 * MediTrace Phase 3C — Step 5: Effective Safety Precedence Resolver
 *
 * Strictly mirrors MediTrace.sol#_checkRestriction (lines 959-984) and temporal expiry:
 * 1. Unit Recall
 * 2. Manufacturer Batch Recall
 * 3. Global Batch Recall
 * 4. Unit Quarantine
 * 5. Manufacturer Batch Quarantine
 * 6. Global Batch Quarantine
 * 7. Temporal Expiry Check (> expiryTimestamp at 23:59:59 UTC)
 * 8. Normal (only after all required documents and identities are verified)
 */

import { MAX_SAFE_EPOCH_SECONDS } from '../firestore/index.js';
import {
  BatchIdentityMismatchError,
  CorruptedDocumentError,
  EntityNotFoundError
} from './errors.js';
import type {
  BatchDocument,
  EffectiveSafetyResult,
  MedicineUnitDocument
} from './types.js';
import {
  validateBatchDocument,
  validateMedicineUnitDocument
} from './validators.js';

export function computeEffectiveSafetyStatus(
  unitInput: MedicineUnitDocument,
  mfrBatchInput: BatchDocument | null | undefined,
  globalBatchInput: BatchDocument | null | undefined,
  evaluationTimestampSec: number
): EffectiveSafetyResult {
  if (
    typeof evaluationTimestampSec !== 'number' ||
    !Number.isSafeInteger(evaluationTimestampSec) ||
    evaluationTimestampSec < 0 ||
    evaluationTimestampSec > MAX_SAFE_EPOCH_SECONDS
  ) {
    throw new CorruptedDocumentError('evaluationTimestampSec must be a valid epoch seconds integer');
  }

  if (!unitInput || typeof unitInput !== 'object') {
    throw new EntityNotFoundError('Medicine unit document is required for safety resolution');
  }
  const unit = validateMedicineUnitDocument(unitInput, unitInput.medicineId);

  const mfrBatch = mfrBatchInput ? validateBatchDocument(mfrBatchInput, unit.mfrBatchKey) : null;
  if (mfrBatch) {
    if (mfrBatch.batchType !== 'MANUFACTURER') {
      throw new BatchIdentityMismatchError(unit.mfrBatchKey, 'Expected MANUFACTURER batch type');
    }
    if (
      mfrBatch.gtin !== unit.gtin ||
      mfrBatch.batchNumber !== unit.batchNumber ||
      mfrBatch.manufacturer !== unit.registeredBy
    ) {
      throw new BatchIdentityMismatchError(
        unit.mfrBatchKey,
        'Manufacturer batch identity does not match medicine unit'
      );
    }
  }

  const globalBatch = globalBatchInput
    ? validateBatchDocument(globalBatchInput, unit.globalBatchKey)
    : null;
  if (globalBatch) {
    if (globalBatch.batchType !== 'GLOBAL') {
      throw new BatchIdentityMismatchError(unit.globalBatchKey, 'Expected GLOBAL batch type');
    }
    if (globalBatch.gtin !== unit.gtin || globalBatch.batchNumber !== unit.batchNumber) {
      throw new BatchIdentityMismatchError(
        unit.globalBatchKey,
        'Global batch identity does not match medicine unit'
      );
    }
  }

  // Stage 1: Unit Recall
  if (unit.isRecalled) {
    return {
      status: 'RECALLED',
      isSafe: false,
      reason: unit.recallReason ?? 'Unit recalled'
    };
  }

  // Stage 2: Manufacturer Batch Recall
  if (mfrBatch?.isRecalled) {
    return {
      status: 'RECALLED',
      isSafe: false,
      reason: mfrBatch.recallReason ?? 'Manufacturer batch recalled'
    };
  }

  // Stage 3: Global Batch Recall
  if (globalBatch?.isRecalled) {
    return {
      status: 'RECALLED',
      isSafe: false,
      reason: globalBatch.recallReason ?? 'Global batch recalled'
    };
  }

  // Stage 4: Unit Quarantine
  if (unit.isQuarantined) {
    return {
      status: 'QUARANTINED',
      isSafe: false,
      reason: unit.quarantineReason ?? 'Unit quarantined'
    };
  }

  // Stage 5: Manufacturer Batch Quarantine
  if (mfrBatch?.isQuarantined) {
    return {
      status: 'QUARANTINED',
      isSafe: false,
      reason: mfrBatch.quarantineReason ?? 'Manufacturer batch quarantined'
    };
  }

  // Stage 6: Global Batch Quarantine
  if (globalBatch?.isQuarantined) {
    return {
      status: 'QUARANTINED',
      isSafe: false,
      reason: globalBatch.quarantineReason ?? 'Global batch quarantined'
    };
  }

  // Stage 7: Required document completeness before NORMAL or EXPIRED verification
  if (!mfrBatch) {
    throw new EntityNotFoundError(
      `Manufacturer batch document "MFR_${unit.mfrBatchKey}" is required before reporting safe status`
    );
  }
  if (!globalBatch) {
    throw new EntityNotFoundError(
      `Global batch document "GLOBAL_${unit.globalBatchKey}" is required before reporting safe status`
    );
  }

  // Stage 8: Temporal Expiry Boundary
  if (evaluationTimestampSec > unit.expiryTimestamp) {
    return {
      status: 'EXPIRED',
      isSafe: false,
      reason: 'Medicine has expired'
    };
  }

  // Stage 9: Normal
  return {
    status: 'NORMAL',
    isSafe: true,
    reason: ''
  };
}
