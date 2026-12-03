/**
 * MediTrace Phase 3C — Step 5: Structural, Cryptographic, Ordering & Timestamp Validators
 */

import { ethers } from 'ethers';
import { Timestamp } from 'firebase-admin/firestore';
import { computeEventId, type DecodedEvent } from '../events/index.js';
import { MEDITRACE_EVENT_NAMES, type MediTraceEventName } from '../contracts/index.js';
import { MAX_SAFE_EPOCH_SECONDS } from '../firestore/index.js';
import {
  BatchIdentityMismatchError,
  ConflictingEntityIdentityError,
  CorruptedDocumentError,
  InvalidOrderError,
  InvalidSafetyStatusError,
  MaterializationReceiptIntegrityError
} from './errors.js';
import {
  COLLECTION_BATCHES,
  COLLECTION_DEFECT_REPORTS,
  COLLECTION_MEDICINE_UNITS,
  COLLECTION_PARTICIPANTS,
  COLLECTION_TRANSFER_AUTHORIZATIONS,
  type AppliedOrder,
  type BatchDocument,
  type BatchType,
  type DefectReportDocument,
  type MaterializedEventReceipt,
  type MedicineUnitDocument,
  type OrderComparison,
  type ParticipantDocument,
  type ParticipantRole,
  type ReceiptAuditPayload,
  type TransferAuthorizationDocument
} from './types.js';

export const HEX_40_REGEX = /^0x[0-9a-f]{40}$/i;
export const LOWERCASE_HEX_40_REGEX = /^0x[0-9a-f]{40}$/;
export const HEX_64_REGEX = /^0x[0-9a-f]{64}$/i;
export const LOWERCASE_HEX_64_REGEX = /^0x[0-9a-f]{64}$/;
export const UNSIGNED_INT_REGEX = /^(0|[1-9]\d*)$/;
export const POSITIVE_INT_REGEX = /^[1-9]\d*$/;
export const EXPIRY_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const abiCoder = ethers.AbiCoder.defaultAbiCoder();

// =========================================
// CANONICAL EVENT ID & TIMESTAMP VALIDATION
// =========================================

export interface ParsedCanonicalEventId {
  eventId: string;
  chainId: number;
  contractAddress: string;
  blockHash: string;
  txHash: string;
  logIndex: number;
}

/**
 * Strictly validates canonical Step 2 event ID format:
 * `${chainId}_${contractAddress}_${blockHash}_${txHash}_${logIndex}`
 * Validates each component independently:
 * - positive safe integer chainId
 * - valid lowercase 20-byte contractAddress
 * - valid lowercase 32-byte blockHash
 * - valid lowercase 32-byte txHash
 * - non-negative safe integer logIndex
 * - exact match with computeEventId(...)
 */
export function parseAndValidateCanonicalEventId(
  eventId: unknown,
  fieldName = 'eventId'
): ParsedCanonicalEventId {
  if (typeof eventId !== 'string' || eventId.length === 0 || eventId !== eventId.trim()) {
    throw new CorruptedDocumentError(
      `Invalid ${fieldName}: must be a non-empty canonical event ID string`
    );
  }

  const parts = eventId.split('_');
  if (parts.length !== 5) {
    throw new CorruptedDocumentError(
      `Invalid ${fieldName}: must follow canonical format chainId_contractAddress_blockHash_txHash_logIndex`
    );
  }

  const [chainIdStr, contractAddress, blockHash, txHash, logIndexStr] = parts as [
    string,
    string,
    string,
    string,
    string
  ];

  if (!POSITIVE_INT_REGEX.test(chainIdStr)) {
    throw new CorruptedDocumentError(`Invalid ${fieldName}: chainId component must be a positive integer`);
  }
  const chainId = Number(chainIdStr);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new CorruptedDocumentError(`Invalid ${fieldName}: chainId exceeds safe integer bounds`);
  }

  if (!LOWERCASE_HEX_40_REGEX.test(contractAddress) || !ethers.isAddress(contractAddress)) {
    throw new CorruptedDocumentError(
      `Invalid ${fieldName}: contractAddress component must be a canonical lowercase 20-byte address`
    );
  }

  if (!LOWERCASE_HEX_64_REGEX.test(blockHash)) {
    throw new CorruptedDocumentError(
      `Invalid ${fieldName}: blockHash component must be a canonical lowercase 32-byte hex string`
    );
  }

  if (!LOWERCASE_HEX_64_REGEX.test(txHash)) {
    throw new CorruptedDocumentError(
      `Invalid ${fieldName}: txHash component must be a canonical lowercase 32-byte hex string`
    );
  }

  if (!UNSIGNED_INT_REGEX.test(logIndexStr)) {
    throw new CorruptedDocumentError(
      `Invalid ${fieldName}: logIndex component must be a non-negative integer`
    );
  }
  const logIndex = Number(logIndexStr);
  if (!Number.isSafeInteger(logIndex) || logIndex < 0) {
    throw new CorruptedDocumentError(`Invalid ${fieldName}: logIndex exceeds safe integer bounds`);
  }

  const recomputed = computeEventId(chainId, contractAddress, blockHash, txHash, logIndex);
  if (recomputed !== eventId) {
    throw new CorruptedDocumentError(`Invalid ${fieldName}: canonical recomputation mismatch`);
  }

  return {
    eventId,
    chainId,
    contractAddress,
    blockHash,
    txHash,
    logIndex
  };
}

/**
 * Validates that a Firestore Timestamp has the expected Timestamp interface,
 * executes `toMillis()` cleanly, and produces a finite safe millisecond value.
 * Produces sanitized errors without leaking underlying error strings or URLs.
 */
export function validateFirestoreTimestamp(
  value: unknown,
  fieldName: string,
  docLabel = 'Document'
): Timestamp {
  if (!value || typeof value !== 'object') {
    throw new CorruptedDocumentError(`${docLabel} ${fieldName} must be a valid Firestore Timestamp`);
  }

  const obj = value as {
    toMillis?: unknown;
    seconds?: unknown;
    nanoseconds?: unknown;
  };

  if (typeof obj.toMillis !== 'function') {
    throw new CorruptedDocumentError(`${docLabel} ${fieldName} is missing Firestore Timestamp interface`);
  }

  if (
    typeof obj.seconds !== 'number' ||
    !Number.isFinite(obj.seconds) ||
    !Number.isSafeInteger(obj.seconds) ||
    obj.seconds < 0 ||
    obj.seconds > MAX_SAFE_EPOCH_SECONDS
  ) {
    throw new CorruptedDocumentError(`${docLabel} ${fieldName} has invalid or missing seconds component`);
  }

  if (
    typeof obj.nanoseconds !== 'number' ||
    !Number.isFinite(obj.nanoseconds) ||
    !Number.isInteger(obj.nanoseconds) ||
    obj.nanoseconds < 0 ||
    obj.nanoseconds > 999_999_999
  ) {
    throw new CorruptedDocumentError(`${docLabel} ${fieldName} has invalid or missing nanoseconds component`);
  }

  let millis: unknown;
  try {
    millis = (obj as { toMillis: () => unknown }).toMillis();
  } catch (err) {
    throw new CorruptedDocumentError(
      `${docLabel} ${fieldName} threw while evaluating toMillis()`,
      err
    );
  }

  if (
    typeof millis !== 'number' ||
    !Number.isFinite(millis) ||
    !Number.isSafeInteger(millis) ||
    millis < 0 ||
    millis > MAX_SAFE_EPOCH_SECONDS * 1000
  ) {
    throw new CorruptedDocumentError(
      `${docLabel} ${fieldName} returned invalid or non-finite millisecond timestamp`
    );
  }

  if (Math.floor(millis / 1000) !== obj.seconds) {
    throw new CorruptedDocumentError(
      `${docLabel} ${fieldName} seconds component disagrees with toMillis()`
    );
  }

  return value as Timestamp;
}

// =========================================
// APPLIED ORDER VALIDATION & COMPARATOR
// =========================================

export function validateAppliedOrder(order: unknown, fieldName = 'appliedOrder'): AppliedOrder {
  if (!order || typeof order !== 'object') {
    throw new InvalidOrderError(`Invalid ${fieldName}: must be a non-null object`);
  }

  const o = order as Record<string, unknown>;

  if (typeof o.blockNumber !== 'number' || !Number.isSafeInteger(o.blockNumber) || o.blockNumber < 0) {
    throw new InvalidOrderError(`Invalid ${fieldName}.blockNumber: must be a non-negative safe integer`);
  }
  if (
    typeof o.transactionIndex !== 'number' ||
    !Number.isSafeInteger(o.transactionIndex) ||
    o.transactionIndex < 0
  ) {
    throw new InvalidOrderError(
      `Invalid ${fieldName}.transactionIndex: must be a non-negative safe integer`
    );
  }
  if (typeof o.logIndex !== 'number' || !Number.isSafeInteger(o.logIndex) || o.logIndex < 0) {
    throw new InvalidOrderError(`Invalid ${fieldName}.logIndex: must be a non-negative safe integer`);
  }

  let parsedId: ParsedCanonicalEventId;
  try {
    parsedId = parseAndValidateCanonicalEventId(o.eventId, `${fieldName}.eventId`);
  } catch (err) {
    throw new InvalidOrderError(
      `Invalid ${fieldName}.eventId: must be a valid canonical event ID`,
      err
    );
  }

  if (parsedId.logIndex !== o.logIndex) {
    throw new InvalidOrderError(
      `Invalid ${fieldName}: eventId logIndex disagrees with order.logIndex`
    );
  }

  return {
    blockNumber: o.blockNumber,
    transactionIndex: o.transactionIndex,
    logIndex: o.logIndex,
    eventId: parsedId.eventId
  };
}

export function compareEventOrders(
  a: AppliedOrder | null | undefined,
  b: AppliedOrder | null | undefined
): OrderComparison {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;

  const validA = validateAppliedOrder(a, 'orderA');
  const validB = validateAppliedOrder(b, 'orderB');

  if (validA.blockNumber !== validB.blockNumber) {
    return validA.blockNumber < validB.blockNumber ? -1 : 1;
  }
  if (validA.transactionIndex !== validB.transactionIndex) {
    return validA.transactionIndex < validB.transactionIndex ? -1 : 1;
  }
  if (validA.logIndex !== validB.logIndex) {
    return validA.logIndex < validB.logIndex ? -1 : 1;
  }
  return 0;
}

export function isStrictlyNewer(
  newOrder: AppliedOrder,
  existingOrder: AppliedOrder | null | undefined
): boolean {
  if (!existingOrder) return true;
  return compareEventOrders(newOrder, existingOrder) === 1;
}

export function buildAppliedOrderFromEvent(event: DecodedEvent): AppliedOrder {
  return validateAppliedOrder(
    {
      blockNumber: event.blockNumber,
      transactionIndex: event.transactionIndex,
      logIndex: event.logIndex,
      eventId: event.eventId
    },
    'eventOrder'
  );
}

// =========================================
// CRYPTOGRAPHIC KEY & EXPIRY HELPERS
// =========================================

export function deriveMedicineId(gtin: string, serialNumber: string): string {
  return ethers
    .keccak256(abiCoder.encode(['string', 'string'], [gtin, serialNumber]))
    .toLowerCase();
}

export function deriveMfrBatchKey(
  manufacturer: string,
  gtin: string,
  batchNumber: string
): string {
  if (!manufacturer || !ethers.isAddress(manufacturer)) {
    throw new BatchIdentityMismatchError('unknown', 'Invalid manufacturer address');
  }
  return ethers
    .keccak256(
      abiCoder.encode(['address', 'string', 'string'], [manufacturer.toLowerCase(), gtin, batchNumber])
    )
    .toLowerCase();
}

export function deriveGlobalBatchKey(gtin: string, batchNumber: string): string {
  return ethers
    .keccak256(abiCoder.encode(['string', 'string'], [gtin, batchNumber]))
    .toLowerCase();
}

/**
 * Replicates MediTrace.sol#_isValidExpiryDate and #_expiryToEndOfDayTimestamp
 * returning Unix seconds at 23:59:59 UTC of the expiry date.
 */
export function parseExpiryToEndOfDayTimestamp(expiryDate: string): number {
  if (typeof expiryDate !== 'string' || !EXPIRY_DATE_REGEX.test(expiryDate)) {
    throw new CorruptedDocumentError('Expiry date must match strict YYYY-MM-DD format');
  }

  const year = Number(expiryDate.slice(0, 4));
  const month = Number(expiryDate.slice(5, 7));
  const day = Number(expiryDate.slice(8, 10));

  if (year < 1970 || year > 9999) {
    throw new CorruptedDocumentError('Expiry year must be between 1970 and 9999');
  }
  if (month < 1 || month > 12) {
    throw new CorruptedDocumentError('Expiry month must be between 1 and 12');
  }

  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  let maxDays: number;
  if (month === 2) {
    maxDays = isLeap ? 29 : 28;
  } else if (month === 4 || month === 6 || month === 9 || month === 11) {
    maxDays = 30;
  } else {
    maxDays = 31;
  }

  if (day < 1 || day > maxDays) {
    throw new CorruptedDocumentError('Expiry calendar day is invalid for given month/year');
  }

  const endOfDayMs = Date.UTC(year, month - 1, day, 23, 59, 59);
  return Math.floor(endOfDayMs / 1000);
}

export function evaluateExpiryDate(
  expiryDate: string,
  evaluationTimestampSec: number
): { status: 'VALID' | 'EXPIRED' | 'UNKNOWN'; expiryTimestamp?: number; reason?: string } {
  try {
    const expiryTimestamp = parseExpiryToEndOfDayTimestamp(expiryDate);
    if (evaluationTimestampSec > expiryTimestamp) {
      return { status: 'EXPIRED', expiryTimestamp, reason: 'Medicine has expired' };
    }
    return { status: 'VALID', expiryTimestamp };
  } catch (err) {
    return {
      status: 'UNKNOWN',
      reason: err instanceof Error ? err.message : 'Invalid expiry date'
    };
  }
}

export function validateIntakeHoldStatus(val: unknown): 'QUARANTINED' | 'RECALLED' {
  if (typeof val !== 'number' || !Number.isInteger(val)) {
    throw new InvalidSafetyStatusError('effectiveSafetyStatus must be an exact integer');
  }
  if (val === 1) return 'QUARANTINED';
  if (val === 2) return 'RECALLED';
  throw new InvalidSafetyStatusError(
    `effectiveSafetyStatus value ${val} is invalid; expected 1 (QUARANTINED) or 2 (RECALLED)`
  );
}

// =========================================
// DOCUMENT PATH DERIVATION
// =========================================

export function participantDocId(address: string): string {
  return address.toLowerCase();
}

export function mfrBatchDocId(mfrBatchKey: string): string {
  return `MFR_${mfrBatchKey.toLowerCase()}`;
}

export function globalBatchDocId(globalBatchKey: string): string {
  return `GLOBAL_${globalBatchKey.toLowerCase()}`;
}

export function transferAuthorizationDocId(manufacturer: string, nonce: string): string {
  return `${manufacturer.toLowerCase()}_${nonce}`;
}

// =========================================
// ENTITY DOCUMENT STRUCTURAL VALIDATORS
// =========================================

export function deriveExpectedParticipantRoles(
  isManufacturer: boolean,
  isDistributor: boolean
): ParticipantRole[] {
  const roles: ParticipantRole[] = [];
  if (isDistributor) roles.push('DISTRIBUTOR');
  if (isManufacturer) roles.push('MANUFACTURER');
  roles.sort();
  return roles;
}

/**
 * Validates all structural invariants of a ParticipantDocument:
 * - valid 20-byte Ethereum address matching expectedAddress and document ID
 * - boolean types for isManufacturer and isDistributor
 * - roles array deterministically matching the two independent boolean flags
 * - all 4 historical order fields are strictly null or valid AppliedOrder objects
 * - lastAppliedOrder is a valid AppliedOrder
 * - createdAt & updatedAt pass Firestore Timestamp validation
 */
export function validateParticipantDocument(
  data: unknown,
  expectedAddress: string
): ParticipantDocument {
  if (!expectedAddress || !ethers.isAddress(expectedAddress)) {
    throw new CorruptedDocumentError('Expected participant address is not a valid Ethereum address');
  }
  const normalizedExpected = expectedAddress.toLowerCase();

  if (!data || typeof data !== 'object') {
    throw new CorruptedDocumentError('Participant document data is missing or not an object');
  }

  const d = data as Record<string, unknown>;

  if (typeof d.address !== 'string' || !HEX_40_REGEX.test(d.address) || !ethers.isAddress(d.address)) {
    throw new CorruptedDocumentError('Participant address is missing or invalid Ethereum address format');
  }
  const normalizedDocAddress = d.address.toLowerCase();
  if (normalizedDocAddress !== normalizedExpected) {
    throw new CorruptedDocumentError(
      `Participant address mismatch: document address does not match expected address ${normalizedExpected}`
    );
  }

  if (typeof d.isManufacturer !== 'boolean') {
    throw new CorruptedDocumentError('Participant isManufacturer flag must be a boolean');
  }
  if (typeof d.isDistributor !== 'boolean') {
    throw new CorruptedDocumentError('Participant isDistributor flag must be a boolean');
  }

  const expectedRoles = deriveExpectedParticipantRoles(d.isManufacturer, d.isDistributor);

  if (!Array.isArray(d.roles)) {
    throw new CorruptedDocumentError('Participant roles must be an array');
  }
  if (d.roles.length !== expectedRoles.length) {
    throw new CorruptedDocumentError('Participant roles array length does not match role flags');
  }
  for (let i = 0; i < expectedRoles.length; i++) {
    if (d.roles[i] !== expectedRoles[i]) {
      throw new CorruptedDocumentError(
        'Participant roles array content does not match independent boolean flags'
      );
    }
  }

  const validateNullableOrder = (val: unknown, name: string): AppliedOrder | null => {
    if (val === null) return null;
    try {
      return validateAppliedOrder(val, name);
    } catch (err) {
      throw new CorruptedDocumentError(
        `Participant document contains invalid ${name}`,
        err
      );
    }
  };

  const manufacturerAuthorizedOrder = validateNullableOrder(
    d.manufacturerAuthorizedOrder,
    'manufacturerAuthorizedOrder'
  );
  const manufacturerRevokedOrder = validateNullableOrder(
    d.manufacturerRevokedOrder,
    'manufacturerRevokedOrder'
  );
  const distributorAuthorizedOrder = validateNullableOrder(
    d.distributorAuthorizedOrder,
    'distributorAuthorizedOrder'
  );
  const distributorRevokedOrder = validateNullableOrder(
    d.distributorRevokedOrder,
    'distributorRevokedOrder'
  );

  let lastAppliedOrder: AppliedOrder;
  try {
    lastAppliedOrder = validateAppliedOrder(d.lastAppliedOrder, 'lastAppliedOrder');
  } catch (err) {
    throw new CorruptedDocumentError('Participant document contains invalid lastAppliedOrder', err);
  }

  // Enforce consistency between historical role orders, active flags, and lastAppliedOrder
  const historicalOrders = [
    manufacturerAuthorizedOrder,
    manufacturerRevokedOrder,
    distributorAuthorizedOrder,
    distributorRevokedOrder
  ].filter((o): o is AppliedOrder => o !== null);

  if (historicalOrders.length === 0) {
    throw new CorruptedDocumentError(
      'Participant document must contain at least one historical role-order record'
    );
  }

  let hasLastOrderMatch = false;
  for (const histOrder of historicalOrders) {
    const cmp = compareEventOrders(histOrder, lastAppliedOrder);
    if (cmp > 0) {
      throw new CorruptedDocumentError(
        'Participant historical role-order field cannot exceed lastAppliedOrder'
      );
    }
    if (cmp === 0 && histOrder.eventId === lastAppliedOrder.eventId) {
      hasLastOrderMatch = true;
    }
  }
  if (!hasLastOrderMatch) {
    throw new CorruptedDocumentError(
      'Participant lastAppliedOrder must match the latest historical role-order event'
    );
  }

  // Independent role-specific consistency checks
  if (d.isManufacturer) {
    if (!manufacturerAuthorizedOrder) {
      throw new CorruptedDocumentError(
        'Participant with active manufacturer role is missing manufacturerAuthorizedOrder'
      );
    }
    if (
      manufacturerRevokedOrder &&
      compareEventOrders(manufacturerAuthorizedOrder, manufacturerRevokedOrder) <= 0
    ) {
      throw new CorruptedDocumentError(
        'Participant active manufacturer role conflicts with newer manufacturerRevokedOrder'
      );
    }
  } else {
    if (manufacturerRevokedOrder) {
      if (
        !manufacturerAuthorizedOrder ||
        compareEventOrders(manufacturerRevokedOrder, manufacturerAuthorizedOrder) <= 0
      ) {
        throw new CorruptedDocumentError(
          'Participant inactive manufacturer revocation order is inconsistent with authorization history'
        );
      }
    } else if (manufacturerAuthorizedOrder) {
      throw new CorruptedDocumentError(
        'Participant with manufacturerAuthorizedOrder and no revocation cannot have isManufacturer=false'
      );
    }
  }

  if (d.isDistributor) {
    if (!distributorAuthorizedOrder) {
      throw new CorruptedDocumentError(
        'Participant with active distributor role is missing distributorAuthorizedOrder'
      );
    }
    if (
      distributorRevokedOrder &&
      compareEventOrders(distributorAuthorizedOrder, distributorRevokedOrder) <= 0
    ) {
      throw new CorruptedDocumentError(
        'Participant active distributor role conflicts with newer distributorRevokedOrder'
      );
    }
  } else {
    if (distributorRevokedOrder) {
      if (
        !distributorAuthorizedOrder ||
        compareEventOrders(distributorRevokedOrder, distributorAuthorizedOrder) <= 0
      ) {
        throw new CorruptedDocumentError(
          'Participant inactive distributor revocation order is inconsistent with authorization history'
        );
      }
    } else if (distributorAuthorizedOrder) {
      throw new CorruptedDocumentError(
        'Participant with distributorAuthorizedOrder and no revocation cannot have isDistributor=false'
      );
    }
  }

  const createdAt = validateFirestoreTimestamp(d.createdAt, 'createdAt', 'Participant');
  const updatedAt = validateFirestoreTimestamp(d.updatedAt, 'updatedAt', 'Participant');

  return {
    address: normalizedDocAddress,
    isManufacturer: d.isManufacturer,
    isDistributor: d.isDistributor,
    roles: expectedRoles,
    manufacturerAuthorizedOrder,
    manufacturerRevokedOrder,
    distributorAuthorizedOrder,
    distributorRevokedOrder,
    lastAppliedOrder,
    createdAt,
    updatedAt
  };
}

/**
 * Validates structural invariants of a MedicineUnitDocument.
 */
export function validateMedicineUnitDocument(
  data: unknown,
  expectedMedicineId: string
): MedicineUnitDocument {
  if (!HEX_64_REGEX.test(expectedMedicineId)) {
    throw new CorruptedDocumentError('Expected medicineId is not a valid 32-byte hex string');
  }
  const normalizedExpectedId = expectedMedicineId.toLowerCase();

  if (!data || typeof data !== 'object') {
    throw new CorruptedDocumentError('Medicine unit document data is missing or not an object');
  }
  const d = data as Record<string, unknown>;

  if (typeof d.medicineId !== 'string' || !HEX_64_REGEX.test(d.medicineId)) {
    throw new CorruptedDocumentError('Medicine unit medicineId is invalid');
  }
  if (d.medicineId.toLowerCase() !== normalizedExpectedId) {
    throw new ConflictingEntityIdentityError('Medicine unit medicineId disagrees with document path');
  }

  if (typeof d.gtin !== 'string' || d.gtin.length === 0) {
    throw new CorruptedDocumentError('Medicine unit gtin must be a non-empty string');
  }
  if (typeof d.serialNumber !== 'string' || d.serialNumber.length === 0) {
    throw new CorruptedDocumentError('Medicine unit serialNumber must be a non-empty string');
  }
  if (deriveMedicineId(d.gtin, d.serialNumber) !== normalizedExpectedId) {
    throw new ConflictingEntityIdentityError(
      'Medicine unit gtin/serialNumber do not hash to medicineId'
    );
  }

  if (typeof d.registeredBy !== 'string' || !HEX_40_REGEX.test(d.registeredBy) || !ethers.isAddress(d.registeredBy)) {
    throw new CorruptedDocumentError('Medicine unit registeredBy is not a valid Ethereum address');
  }
  const registeredBy = d.registeredBy.toLowerCase();

  if (typeof d.batchNumber !== 'string' || d.batchNumber.length === 0) {
    throw new CorruptedDocumentError('Medicine unit batchNumber must be a non-empty string');
  }
  if (typeof d.expiryDate !== 'string') {
    throw new CorruptedDocumentError('Medicine unit expiryDate must be a string');
  }
  const expectedExpiryTs = parseExpiryToEndOfDayTimestamp(d.expiryDate);
  if (d.expiryTimestamp !== expectedExpiryTs) {
    throw new CorruptedDocumentError('Medicine unit expiryTimestamp disagrees with expiryDate');
  }

  if (typeof d.mfrBatchKey !== 'string' || !HEX_64_REGEX.test(d.mfrBatchKey)) {
    throw new CorruptedDocumentError('Medicine unit mfrBatchKey is invalid');
  }
  if (deriveMfrBatchKey(registeredBy, d.gtin, d.batchNumber) !== d.mfrBatchKey.toLowerCase()) {
    throw new CorruptedDocumentError('Medicine unit mfrBatchKey disagrees with batch identity');
  }

  if (typeof d.globalBatchKey !== 'string' || !HEX_64_REGEX.test(d.globalBatchKey)) {
    throw new CorruptedDocumentError('Medicine unit globalBatchKey is invalid');
  }
  if (deriveGlobalBatchKey(d.gtin, d.batchNumber) !== d.globalBatchKey.toLowerCase()) {
    throw new CorruptedDocumentError('Medicine unit globalBatchKey disagrees with batch identity');
  }

  if (d.status !== 'Registered' && d.status !== 'Dispatched' && d.status !== 'Received') {
    throw new CorruptedDocumentError('Medicine unit status is invalid');
  }

  if (typeof d.isQuarantined !== 'boolean' || typeof d.isRecalled !== 'boolean') {
    throw new CorruptedDocumentError('Medicine unit safety booleans must be booleans');
  }

  const validateNullableAddr = (val: unknown, name: string): string | null => {
    if (val === null) return null;
    if (typeof val !== 'string' || !HEX_40_REGEX.test(val) || !ethers.isAddress(val)) {
      throw new CorruptedDocumentError(`Medicine unit ${name} is not a valid Ethereum address`);
    }
    return val.toLowerCase();
  };

  const validateNullableStr = (val: unknown, name: string): string | null => {
    if (val === null) return null;
    if (typeof val !== 'string') {
      throw new CorruptedDocumentError(`Medicine unit ${name} must be a string or null`);
    }
    return val;
  };

  const validateNullableTs = (val: unknown, name: string): Timestamp | null => {
    if (val === null) return null;
    return validateFirestoreTimestamp(val, name, 'MedicineUnit');
  };

  const validateNullableOrder = (val: unknown, name: string): AppliedOrder | null => {
    if (val === null) return null;
    try {
      return validateAppliedOrder(val, name);
    } catch (err) {
      throw new CorruptedDocumentError(`Medicine unit contains invalid ${name}`, err);
    }
  };

  const registeredAt = validateFirestoreTimestamp(d.registeredAt, 'registeredAt', 'MedicineUnit');
  const createdAt = validateFirestoreTimestamp(d.createdAt, 'createdAt', 'MedicineUnit');
  const updatedAt = validateFirestoreTimestamp(d.updatedAt, 'updatedAt', 'MedicineUnit');

  let registeredAtOrder: AppliedOrder;
  let lastAppliedOrder: AppliedOrder;
  try {
    registeredAtOrder = validateAppliedOrder(d.registeredAtOrder, 'registeredAtOrder');
    lastAppliedOrder = validateAppliedOrder(d.lastAppliedOrder, 'lastAppliedOrder');
  } catch (err) {
    throw new CorruptedDocumentError('Medicine unit contains invalid ordering metadata', err);
  }

  const dispatchedTo = validateNullableAddr(d.dispatchedTo, 'dispatchedTo');
  const dispatchedAt = validateNullableTs(d.dispatchedAt, 'dispatchedAt');
  const dispatchedAtOrder = validateNullableOrder(d.dispatchedAtOrder, 'dispatchedAtOrder');
  const receivedBy = validateNullableAddr(d.receivedBy, 'receivedBy');
  const receivedAt = validateNullableTs(d.receivedAt, 'receivedAt');
  const receivedAtOrder = validateNullableOrder(d.receivedAtOrder, 'receivedAtOrder');

  const quarantineReason = validateNullableStr(d.quarantineReason, 'quarantineReason');
  const quarantinedBy = validateNullableAddr(d.quarantinedBy, 'quarantinedBy');
  const quarantinedAt = validateNullableTs(d.quarantinedAt, 'quarantinedAt');
  const quarantineLiftReason = validateNullableStr(d.quarantineLiftReason, 'quarantineLiftReason');
  const quarantineLiftedAt = validateNullableTs(d.quarantineLiftedAt, 'quarantineLiftedAt');

  const recallReason = validateNullableStr(d.recallReason, 'recallReason');
  const recalledBy = validateNullableAddr(d.recalledBy, 'recalledBy');
  const recalledAt = validateNullableTs(d.recalledAt, 'recalledAt');

  let intakeSafetyHold: MedicineUnitDocument['intakeSafetyHold'] = null;
  if (d.intakeSafetyHold !== null) {
    if (!d.intakeSafetyHold || typeof d.intakeSafetyHold !== 'object') {
      throw new CorruptedDocumentError('Medicine unit intakeSafetyHold must be object or null');
    }
    const hold = d.intakeSafetyHold as Record<string, unknown>;
    if (
      typeof hold.occurredUnderHold !== 'boolean' ||
      (hold.holdStatusAtIntake !== 'QUARANTINED' && hold.holdStatusAtIntake !== 'RECALLED') ||
      typeof hold.holdReasonAtIntake !== 'string'
    ) {
      throw new CorruptedDocumentError('Medicine unit intakeSafetyHold has invalid fields');
    }
    const holdRecordedAt = validateFirestoreTimestamp(
      hold.recordedAt,
      'intakeSafetyHold.recordedAt',
      'MedicineUnit'
    );
    const parsedIntakeId = parseAndValidateCanonicalEventId(
      hold.intakeEventId,
      'intakeSafetyHold.intakeEventId'
    );
    intakeSafetyHold = {
      occurredUnderHold: hold.occurredUnderHold,
      holdStatusAtIntake: hold.holdStatusAtIntake,
      holdReasonAtIntake: hold.holdReasonAtIntake,
      recordedAt: holdRecordedAt,
      intakeEventId: parsedIntakeId.eventId
    };
  }

  // Lifecycle ordering & status tuple consistency (MediTrace.sol Registered -> Dispatched -> Received)
  if (compareEventOrders(registeredAtOrder, lastAppliedOrder) > 0) {
    throw new CorruptedDocumentError(
      'Medicine unit registeredAtOrder cannot exceed lastAppliedOrder'
    );
  }

  if (d.status === 'Registered') {
    if (
      dispatchedTo !== null ||
      dispatchedAt !== null ||
      dispatchedAtOrder !== null ||
      receivedBy !== null ||
      receivedAt !== null ||
      receivedAtOrder !== null ||
      intakeSafetyHold !== null
    ) {
      throw new CorruptedDocumentError(
        'Medicine unit with status Registered cannot contain dispatch, receipt, or intake-hold metadata'
      );
    }
  } else if (d.status === 'Dispatched') {
    if (dispatchedTo === null || dispatchedAt === null || dispatchedAtOrder === null) {
      throw new CorruptedDocumentError(
        'Medicine unit with status Dispatched is missing required dispatch metadata'
      );
    }
    if (
      compareEventOrders(registeredAtOrder, dispatchedAtOrder) >= 0 ||
      compareEventOrders(dispatchedAtOrder, lastAppliedOrder) > 0
    ) {
      throw new CorruptedDocumentError(
        'Medicine unit dispatchedAtOrder must strictly follow registeredAtOrder and not exceed lastAppliedOrder'
      );
    }
    if (
      receivedBy !== null ||
      receivedAt !== null ||
      receivedAtOrder !== null ||
      intakeSafetyHold !== null
    ) {
      throw new CorruptedDocumentError(
        'Medicine unit with status Dispatched cannot contain receipt or intake-hold metadata'
      );
    }
  } else {
    // status === 'Received'
    if (
      dispatchedTo === null ||
      dispatchedAt === null ||
      dispatchedAtOrder === null ||
      receivedBy === null ||
      receivedAt === null ||
      receivedAtOrder === null
    ) {
      throw new CorruptedDocumentError(
        'Medicine unit with status Received is missing required dispatch or receipt metadata'
      );
    }
    if (receivedBy !== dispatchedTo) {
      throw new CorruptedDocumentError(
        'Medicine unit receivedBy must match dispatchedTo per MediTrace.sol#L595'
      );
    }
    if (
      compareEventOrders(registeredAtOrder, dispatchedAtOrder) >= 0 ||
      compareEventOrders(dispatchedAtOrder, receivedAtOrder) >= 0 ||
      compareEventOrders(receivedAtOrder, lastAppliedOrder) > 0
    ) {
      throw new CorruptedDocumentError(
        'Medicine unit lifecycle orders must satisfy registeredAtOrder < dispatchedAtOrder < receivedAtOrder <= lastAppliedOrder'
      );
    }
  }

  // Quarantine state/reason consistency (MediTrace.sol#L695, #L709-L731)
  if (d.isQuarantined) {
    if (
      quarantineReason === null ||
      quarantineReason.length === 0 ||
      quarantinedBy === null ||
      quarantinedAt === null ||
      quarantineLiftReason !== null ||
      quarantineLiftedAt !== null
    ) {
      throw new CorruptedDocumentError(
        'Quarantined medicine unit has inconsistent quarantine or lift metadata'
      );
    }
  } else {
    if (quarantineReason !== null) {
      throw new CorruptedDocumentError(
        'Unquarantined medicine unit must have null quarantineReason'
      );
    }
    const hasAnyLift = quarantineLiftReason !== null || quarantineLiftedAt !== null;
    const hasAnyQuar = quarantinedBy !== null || quarantinedAt !== null;
    if (hasAnyLift) {
      if (
        !quarantinedBy ||
        !quarantinedAt ||
        !quarantineLiftReason ||
        quarantineLiftReason.length === 0 ||
        !quarantineLiftedAt
      ) {
        throw new CorruptedDocumentError(
          'Medicine unit with lifted quarantine has incomplete quarantine or lift metadata'
        );
      }
    } else if (hasAnyQuar) {
      throw new CorruptedDocumentError(
        'Unquarantined medicine unit cannot have active quarantine actor/timestamp without lift metadata'
      );
    }
  }

  // Recall state/reason consistency (MediTrace.sol#L695, #L732-L743)
  if (d.isRecalled) {
    if (
      recallReason === null ||
      recallReason.length === 0 ||
      recalledBy === null ||
      recalledAt === null
    ) {
      throw new CorruptedDocumentError(
        'Recalled medicine unit is missing required recall reason, initiator, or timestamp'
      );
    }
  } else if (recallReason !== null || recalledBy !== null || recalledAt !== null) {
    throw new CorruptedDocumentError(
      'Non-recalled medicine unit cannot contain recall metadata'
    );
  }

  return {
    medicineId: normalizedExpectedId,
    gtin: d.gtin,
    serialNumber: d.serialNumber,
    registeredBy,
    registeredAt,
    registeredAtOrder,
    batchNumber: d.batchNumber,
    expiryDate: d.expiryDate,
    expiryTimestamp: expectedExpiryTs,
    mfrBatchKey: d.mfrBatchKey.toLowerCase(),
    globalBatchKey: d.globalBatchKey.toLowerCase(),
    status: d.status,
    dispatchedTo,
    dispatchedAt,
    dispatchedAtOrder,
    receivedBy,
    receivedAt,
    receivedAtOrder,
    isQuarantined: d.isQuarantined,
    quarantineReason,
    quarantinedBy,
    quarantinedAt,
    quarantineLiftReason,
    quarantineLiftedAt,
    isRecalled: d.isRecalled,
    recallReason,
    recalledBy,
    recalledAt,
    intakeSafetyHold,
    lastAppliedOrder,
    createdAt,
    updatedAt
  };
}

/**
 * Validates structural invariants of a BatchDocument.
 */
export function validateBatchDocument(data: unknown, expectedKey?: string): BatchDocument {
  if (expectedKey !== undefined && !HEX_64_REGEX.test(expectedKey)) {
    throw new BatchIdentityMismatchError(String(expectedKey), 'Invalid expectedKey syntax');
  }
  if (!data || typeof data !== 'object') {
    throw new CorruptedDocumentError('Stored batch document is null or not an object');
  }
  const d = data as Record<string, unknown>;

  if (typeof d.batchKey !== 'string' || !HEX_64_REGEX.test(d.batchKey)) {
    throw new CorruptedDocumentError('Stored batch document contains invalid batchKey');
  }
  const batchKey = d.batchKey.toLowerCase();
  if (expectedKey !== undefined && batchKey !== expectedKey.toLowerCase()) {
    throw new BatchIdentityMismatchError(expectedKey, 'Batch key mismatch');
  }

  if (d.batchType !== 'MANUFACTURER' && d.batchType !== 'GLOBAL') {
    throw new CorruptedDocumentError('Stored batch document contains invalid batchType');
  }

  if (typeof d.gtin !== 'string' || d.gtin.length === 0) {
    throw new CorruptedDocumentError('Stored batch document contains invalid GTIN');
  }
  if (typeof d.batchNumber !== 'string' || d.batchNumber.length === 0) {
    throw new CorruptedDocumentError('Stored batch document contains invalid batchNumber');
  }

  let manufacturer: string | null = null;
  if (d.batchType === 'MANUFACTURER') {
    if (
      typeof d.manufacturer !== 'string' ||
      !HEX_40_REGEX.test(d.manufacturer) ||
      !ethers.isAddress(d.manufacturer)
    ) {
      throw new CorruptedDocumentError('Stored manufacturer batch contains invalid manufacturer address');
    }
    manufacturer = d.manufacturer.toLowerCase();
    if (deriveMfrBatchKey(manufacturer, d.gtin, d.batchNumber) !== batchKey) {
      throw new CorruptedDocumentError('Stored manufacturer batchKey disagrees with identity tuple');
    }
  } else {
    if (d.manufacturer !== null) {
      throw new CorruptedDocumentError('Stored global batch contains non-null manufacturer');
    }
    if (deriveGlobalBatchKey(d.gtin, d.batchNumber) !== batchKey) {
      throw new CorruptedDocumentError('Stored global batchKey disagrees with identity tuple');
    }
  }

  if (typeof d.isQuarantined !== 'boolean' || typeof d.isRecalled !== 'boolean') {
    throw new CorruptedDocumentError('Stored batch safety flags must be booleans');
  }
  if (d.safetyStatus !== 'NORMAL' && d.safetyStatus !== 'QUARANTINED' && d.safetyStatus !== 'RECALLED') {
    throw new CorruptedDocumentError('Stored batch safetyStatus is invalid');
  }

  if (
    typeof d.unitCount !== 'number' ||
    !Number.isSafeInteger(d.unitCount) ||
    d.unitCount < 0
  ) {
    throw new CorruptedDocumentError('Stored batch unitCount must be a non-negative integer');
  }
  if (
    typeof d.defectReportCount !== 'number' ||
    !Number.isSafeInteger(d.defectReportCount) ||
    d.defectReportCount < 0
  ) {
    throw new CorruptedDocumentError('Stored batch defectReportCount must be a non-negative integer');
  }

  const validateNullableStr = (val: unknown, name: string): string | null => {
    if (val === null) return null;
    if (typeof val !== 'string') {
      throw new CorruptedDocumentError(`Stored batch ${name} must be string or null`);
    }
    return val;
  };

  const quarantineReason = validateNullableStr(d.quarantineReason, 'quarantineReason');
  const quarantineLiftReason = validateNullableStr(d.quarantineLiftReason, 'quarantineLiftReason');
  const recallReason = validateNullableStr(d.recallReason, 'recallReason');

  // Enforce strict recall-precedes-quarantine safetyStatus invariant (MediTrace.sol#L959-L984)
  const expectedSafetyStatus = d.isRecalled
    ? 'RECALLED'
    : d.isQuarantined
      ? 'QUARANTINED'
      : 'NORMAL';
  if (d.safetyStatus !== expectedSafetyStatus) {
    throw new CorruptedDocumentError(
      'Stored batch safetyStatus disagrees with isRecalled and isQuarantined flags'
    );
  }

  if (d.isQuarantined) {
    if (quarantineReason === null || quarantineReason.length === 0) {
      throw new CorruptedDocumentError('Quarantined batch must have a non-empty quarantineReason');
    }
  } else if (quarantineReason !== null) {
    throw new CorruptedDocumentError('Unquarantined batch must have null quarantineReason');
  }

  if (d.isRecalled) {
    if (recallReason === null || recallReason.length === 0) {
      throw new CorruptedDocumentError('Recalled batch must have a non-empty recallReason');
    }
  } else if (recallReason !== null) {
    throw new CorruptedDocumentError('Non-recalled batch must have null recallReason');
  }

  let lastAppliedOrder: AppliedOrder;
  try {
    lastAppliedOrder = validateAppliedOrder(d.lastAppliedOrder, 'lastAppliedOrder');
  } catch (err) {
    throw new CorruptedDocumentError('Stored batch document contains invalid lastAppliedOrder', err);
  }

  const createdAt = validateFirestoreTimestamp(d.createdAt, 'createdAt', 'Batch');
  const updatedAt = validateFirestoreTimestamp(d.updatedAt, 'updatedAt', 'Batch');

  return {
    batchKey,
    batchType: d.batchType,
    gtin: d.gtin,
    batchNumber: d.batchNumber,
    manufacturer,
    isQuarantined: d.isQuarantined,
    quarantineReason,
    quarantineLiftReason,
    isRecalled: d.isRecalled,
    recallReason,
    safetyStatus: d.safetyStatus,
    unitCount: d.unitCount,
    defectReportCount: d.defectReportCount,
    lastAppliedOrder,
    createdAt,
    updatedAt
  };
}

/**
 * Validates input parameters and existing batch document identity tuple before updating.
 */
export function validateBatchIdentityOnUpdate(
  existingData: unknown,
  expectedKey: string,
  expectedType: BatchType,
  expectedGtin: string,
  expectedBatchNumber: string,
  expectedManufacturer: string | null
): BatchDocument {
  if (!HEX_64_REGEX.test(expectedKey)) {
    throw new BatchIdentityMismatchError(String(expectedKey), 'Invalid expectedKey parameter syntax');
  }
  if (expectedType === 'MANUFACTURER') {
    if (!expectedManufacturer || !ethers.isAddress(expectedManufacturer)) {
      throw new BatchIdentityMismatchError(expectedKey, 'Invalid expectedManufacturer parameter syntax');
    }
  } else if (expectedManufacturer !== null) {
    throw new BatchIdentityMismatchError(
      expectedKey,
      'Global batch expectedManufacturer parameter must be null'
    );
  }

  const validated = validateBatchDocument(existingData, expectedKey);

  if (validated.batchType !== expectedType) {
    throw new BatchIdentityMismatchError(expectedKey, 'Batch type mismatch');
  }
  if (validated.gtin !== expectedGtin) {
    throw new BatchIdentityMismatchError(expectedKey, 'GTIN mismatch');
  }
  if (validated.batchNumber !== expectedBatchNumber) {
    throw new BatchIdentityMismatchError(expectedKey, 'Batch number mismatch');
  }
  if (expectedType === 'MANUFACTURER') {
    if (validated.manufacturer?.toLowerCase() !== expectedManufacturer!.toLowerCase()) {
      throw new BatchIdentityMismatchError(expectedKey, 'Manufacturer address mismatch');
    }
  } else if (validated.manufacturer !== null) {
    throw new CorruptedDocumentError('Stored global batch contains non-null manufacturer');
  }

  return validated;
}

/**
 * Validates structural invariants of an immutable DefectReportDocument.
 */
export function validateDefectReportDocument(
  data: unknown,
  expectedEventId: string
): DefectReportDocument {
  const parsedExpected = parseAndValidateCanonicalEventId(expectedEventId, 'expectedDefectId');

  if (!data || typeof data !== 'object') {
    throw new CorruptedDocumentError('Defect report document data is missing or not an object');
  }
  const d = data as Record<string, unknown>;

  const parsedDocId = parseAndValidateCanonicalEventId(d.defectId, 'defectReport.defectId');
  if (parsedDocId.eventId !== parsedExpected.eventId) {
    throw new ConflictingEntityIdentityError('Defect report defectId disagrees with expected eventId');
  }

  if (typeof d.mfrBatchKey !== 'string' || !HEX_64_REGEX.test(d.mfrBatchKey)) {
    throw new CorruptedDocumentError('Defect report mfrBatchKey is invalid');
  }
  if (
    typeof d.reporter !== 'string' ||
    !HEX_40_REGEX.test(d.reporter) ||
    !ethers.isAddress(d.reporter)
  ) {
    throw new CorruptedDocumentError('Defect report reporter is invalid');
  }
  if (typeof d.gtin !== 'string' || d.gtin.length === 0) {
    throw new CorruptedDocumentError('Defect report gtin must be non-empty');
  }
  if (typeof d.batchNumber !== 'string' || d.batchNumber.length === 0) {
    throw new CorruptedDocumentError('Defect report batchNumber must be non-empty');
  }
  if (typeof d.reason !== 'string' || d.reason.length === 0) {
    throw new CorruptedDocumentError('Defect report reason must be non-empty');
  }
  if (typeof d.evidenceURI !== 'string') {
    throw new CorruptedDocumentError('Defect report evidenceURI must be a string');
  }

  const reportedAt = validateFirestoreTimestamp(d.reportedAt, 'reportedAt', 'DefectReport');
  let appliedOrder: AppliedOrder;
  try {
    appliedOrder = validateAppliedOrder(d.appliedOrder, 'appliedOrder');
  } catch (err) {
    throw new CorruptedDocumentError('Defect report contains invalid appliedOrder', err);
  }

  return {
    defectId: parsedDocId.eventId,
    mfrBatchKey: d.mfrBatchKey.toLowerCase(),
    reporter: d.reporter.toLowerCase(),
    gtin: d.gtin,
    batchNumber: d.batchNumber,
    reason: d.reason,
    evidenceURI: d.evidenceURI,
    reportedAt,
    appliedOrder
  };
}

/**
 * Validates structural invariants of an immutable TransferAuthorizationDocument.
 */
export function validateTransferAuthorizationDocument(
  data: unknown,
  expectedAuthorizationKey: string
): TransferAuthorizationDocument {
  if (!data || typeof data !== 'object') {
    throw new CorruptedDocumentError('Transfer authorization document data is missing or not an object');
  }
  const d = data as Record<string, unknown>;

  if (typeof d.authorizationKey !== 'string' || d.authorizationKey !== expectedAuthorizationKey) {
    throw new ConflictingEntityIdentityError(
      'Transfer authorization key disagrees with expected manufacturer_nonce key'
    );
  }

  if (
    typeof d.manufacturer !== 'string' ||
    !HEX_40_REGEX.test(d.manufacturer) ||
    !ethers.isAddress(d.manufacturer)
  ) {
    throw new CorruptedDocumentError('Transfer authorization manufacturer is invalid');
  }
  if (
    typeof d.distributor !== 'string' ||
    !HEX_40_REGEX.test(d.distributor) ||
    !ethers.isAddress(d.distributor)
  ) {
    throw new CorruptedDocumentError('Transfer authorization distributor is invalid');
  }
  if (typeof d.nonce !== 'string' || !UNSIGNED_INT_REGEX.test(d.nonce)) {
    throw new CorruptedDocumentError('Transfer authorization nonce must be an unsigned decimal string');
  }

  if (`${d.manufacturer.toLowerCase()}_${d.nonce}` !== expectedAuthorizationKey) {
    throw new CorruptedDocumentError(
      'Transfer authorization manufacturer/nonce do not match authorizationKey'
    );
  }

  const parsedEvent = parseAndValidateCanonicalEventId(d.eventId, 'transferAuth.eventId');

  if (typeof d.blockHash !== 'string' || !HEX_64_REGEX.test(d.blockHash)) {
    throw new CorruptedDocumentError('Transfer authorization blockHash is invalid');
  }
  if (typeof d.transactionHash !== 'string' || !HEX_64_REGEX.test(d.transactionHash)) {
    throw new CorruptedDocumentError('Transfer authorization transactionHash is invalid');
  }
  if (typeof d.blockNumber !== 'number' || !Number.isSafeInteger(d.blockNumber) || d.blockNumber < 0) {
    throw new CorruptedDocumentError('Transfer authorization blockNumber is invalid');
  }
  if (
    typeof d.transactionIndex !== 'number' ||
    !Number.isSafeInteger(d.transactionIndex) ||
    d.transactionIndex < 0
  ) {
    throw new CorruptedDocumentError('Transfer authorization transactionIndex is invalid');
  }
  if (typeof d.logIndex !== 'number' || !Number.isSafeInteger(d.logIndex) || d.logIndex < 0) {
    throw new CorruptedDocumentError('Transfer authorization logIndex is invalid');
  }

  let appliedOrder: AppliedOrder;
  try {
    appliedOrder = validateAppliedOrder(d.appliedOrder, 'appliedOrder');
  } catch (err) {
    throw new CorruptedDocumentError('Transfer authorization contains invalid appliedOrder', err);
  }

  const usedAt = validateFirestoreTimestamp(d.usedAt, 'usedAt', 'TransferAuthorization');

  return {
    authorizationKey: d.authorizationKey,
    manufacturer: d.manufacturer.toLowerCase(),
    distributor: d.distributor.toLowerCase(),
    nonce: d.nonce,
    eventId: parsedEvent.eventId,
    blockHash: d.blockHash.toLowerCase(),
    blockNumber: d.blockNumber,
    transactionHash: d.transactionHash.toLowerCase(),
    transactionIndex: d.transactionIndex,
    logIndex: d.logIndex,
    appliedOrder,
    usedAt
  };
}

// =========================================
// RECEIPT INTEGRITY VALIDATION
// =========================================

function haveExactSetEquality(actual: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(actual)) return false;
  if (actual.length !== expected.length) return false;
  for (const item of actual) {
    if (typeof item !== 'string') return false;
  }
  const actualSet = new Set(actual);
  if (actualSet.size !== actual.length) return false; // reject duplicates
  for (const exp of expected) {
    if (!actualSet.has(exp)) return false;
  }
  return true;
}

/**
 * Validates an existing MaterializedEventReceipt against canonical event metadata,
 * expected collections, expected document paths, AppliedOrder, and auditPayload.
 * Throws sanitized MaterializationReceiptIntegrityError never leaking field values.
 */
export function validateMaterializedReceipt(
  data: unknown,
  event: DecodedEvent,
  expectedCollections: readonly string[],
  expectedDocumentIds: readonly string[],
  expectedAuditPayload?: ReceiptAuditPayload
): MaterializedEventReceipt {
  const eventId = event.eventId;

  if (!data || typeof data !== 'object') {
    throw new MaterializationReceiptIntegrityError(eventId, 'document');
  }
  const r = data as Record<string, unknown>;

  if (typeof r.eventId !== 'string') {
    throw new MaterializationReceiptIntegrityError(eventId, 'eventId');
  }
  try {
    parseAndValidateCanonicalEventId(r.eventId, 'receipt.eventId');
  } catch (err) {
    throw new MaterializationReceiptIntegrityError(eventId, 'eventId', err);
  }
  if (r.eventId !== event.eventId) {
    throw new MaterializationReceiptIntegrityError(eventId, 'eventId');
  }

  if (typeof r.eventName !== 'string' || !MEDITRACE_EVENT_NAMES.includes(r.eventName as MediTraceEventName)) {
    throw new MaterializationReceiptIntegrityError(eventId, 'eventName');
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

  let validatedOrder: AppliedOrder;
  try {
    validatedOrder = validateAppliedOrder(r.appliedOrder, 'receipt.appliedOrder');
  } catch (err) {
    throw new MaterializationReceiptIntegrityError(eventId, 'appliedOrder', err);
  }

  const eventOrder = buildAppliedOrderFromEvent(event);
  if (compareEventOrders(validatedOrder, eventOrder) !== 0 || validatedOrder.eventId !== event.eventId) {
    throw new MaterializationReceiptIntegrityError(eventId, 'appliedOrder');
  }

  if (!haveExactSetEquality(r.affectedCollections, expectedCollections)) {
    throw new MaterializationReceiptIntegrityError(eventId, 'affectedCollections');
  }

  if (!haveExactSetEquality(r.affectedDocumentIds, expectedDocumentIds)) {
    throw new MaterializationReceiptIntegrityError(eventId, 'affectedDocumentIds');
  }

  try {
    validateFirestoreTimestamp(r.materializedAt, 'materializedAt', 'Receipt');
  } catch (err) {
    throw new MaterializationReceiptIntegrityError(eventId, 'materializedAt', err);
  }

  if (expectedAuditPayload !== undefined) {
    if (!r.auditPayload || typeof r.auditPayload !== 'object' || Array.isArray(r.auditPayload)) {
      throw new MaterializationReceiptIntegrityError(eventId, 'auditPayload');
    }
    const payload = r.auditPayload as Record<string, unknown>;
    const expectedKeys = new Set(
      Object.entries(expectedAuditPayload)
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k)
    );
    for (const actualKey of Object.keys(payload)) {
      if (!expectedKeys.has(actualKey)) {
        throw new MaterializationReceiptIntegrityError(eventId, `auditPayload.${actualKey}`);
      }
    }
    for (const [k, expectedVal] of Object.entries(expectedAuditPayload)) {
      if (expectedVal === undefined) continue;
      const actualVal = payload[k];
      if (typeof actualVal !== 'string' || actualVal.toLowerCase() !== expectedVal.toLowerCase()) {
        throw new MaterializationReceiptIntegrityError(eventId, `auditPayload.${k}`);
      }
    }
  } else if (r.auditPayload !== undefined) {
    throw new MaterializationReceiptIntegrityError(eventId, 'auditPayload');
  }

  return r as unknown as MaterializedEventReceipt;
}

/**
 * Helper returning expected collections for events with static collection sets.
 */
export function getExpectedCollectionsForEvent(eventName: MediTraceEventName): string[] {
  switch (eventName) {
    case 'MedicineRegistered':
      return [COLLECTION_MEDICINE_UNITS, COLLECTION_BATCHES];
    case 'MedicineDispatched':
    case 'MedicineReceived':
    case 'MedicineReceivedUnderSafetyHold':
    case 'MedicineQuarantined':
    case 'MedicineQuarantineLifted':
    case 'MedicineRecalled':
      return [COLLECTION_MEDICINE_UNITS];
    case 'MfrBatchQuarantined':
    case 'MfrBatchQuarantineLifted':
    case 'MfrBatchRecalled':
    case 'GlobalBatchQuarantined':
    case 'GlobalBatchQuarantineLifted':
    case 'GlobalBatchRecalled':
      return [COLLECTION_BATCHES];
    case 'ManufacturerAuthorized':
    case 'ManufacturerRevoked':
    case 'DistributorAuthorized':
    case 'DistributorRevoked':
      return [COLLECTION_PARTICIPANTS];
    case 'DefectReported':
      return [COLLECTION_DEFECT_REPORTS, COLLECTION_BATCHES];
    case 'TransferAuthorizationUsed':
      return [COLLECTION_TRANSFER_AUTHORIZATIONS];
  }
}
