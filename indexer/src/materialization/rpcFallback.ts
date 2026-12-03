/**
 * MediTrace Phase 3C — Step 5: Out-of-Transaction RPC & Calldata Verification
 *
 * All RPC calls execute strictly OUTSIDE Firestore transactions and enforce
 * Step 3 bounded retry + credential sanitization.
 */

import { ethers } from 'ethers';
import {
  EVENT_TOPIC_HASHES,
  MEDITRACE_ABI
} from '../contracts/index.js';
import type { DecodedEvent } from '../events/index.js';
import { MAX_SAFE_EPOCH_SECONDS } from '../firestore/index.js';
import {
  executeRpcWithRetry,
  RpcError,
  sanitizeErrorMessage,
  type RpcClient
} from '../rpc/index.js';
import {
  CalldataVerificationError,
  RpcVerificationError
} from './errors.js';
import type { ValidatedMedicineRegistrationData } from './types.js';
import {
  deriveGlobalBatchKey,
  deriveMedicineId,
  deriveMfrBatchKey,
  parseExpiryToEndOfDayTimestamp
} from './validators.js';

/**
 * Exact contract function ABIs from blockchain/contracts/MediTrace.sol
 */
const MEDITRACE_FUNCTION_ABI_FRAGMENTS = [
  {
    inputs: [
      { internalType: 'string', name: 'gtin', type: 'string' },
      { internalType: 'string', name: 'serialNumber', type: 'string' }
    ],
    name: 'getMedicine',
    outputs: [
      {
        components: [
          { internalType: 'string', name: 'gtin', type: 'string' },
          { internalType: 'string', name: 'serialNumber', type: 'string' },
          { internalType: 'string', name: 'batchNumber', type: 'string' },
          { internalType: 'string', name: 'expiryDate', type: 'string' },
          { internalType: 'uint8', name: 'status', type: 'uint8' },
          { internalType: 'address', name: 'registeredBy', type: 'address' },
          { internalType: 'address', name: 'dispatchedTo', type: 'address' },
          { internalType: 'uint256', name: 'registeredAt', type: 'uint256' },
          { internalType: 'uint256', name: 'dispatchedAt', type: 'uint256' },
          { internalType: 'uint256', name: 'receivedAt', type: 'uint256' }
        ],
        internalType: 'struct MediTrace.Medicine',
        name: '',
        type: 'tuple'
      }
    ],
    stateMutability: 'view',
    type: 'function'
  },
  {
    inputs: [
      { internalType: 'address', name: 'manufacturer', type: 'address' },
      { internalType: 'string', name: 'gtin', type: 'string' },
      { internalType: 'string', name: 'batchNumber', type: 'string' },
      { internalType: 'string', name: 'reason', type: 'string' },
      { internalType: 'string', name: 'evidenceURI', type: 'string' }
    ],
    name: 'reportDefect',
    outputs: [],
    stateMutability: 'nonpayable',
    type: 'function'
  }
] as const;

export const MEDITRACE_STEP5_INTERFACE: ethers.Interface = new ethers.Interface([
  ...MEDITRACE_ABI,
  ...MEDITRACE_FUNCTION_ABI_FRAGMENTS
]);

export const REPORT_DEFECT_SELECTOR: string =
  MEDITRACE_STEP5_INTERFACE.getFunction('reportDefect')!.selector.toLowerCase();

/**
 * Pre-fetches immutable Medicine registration fields via eth_call getMedicine(gtin, serialNumber)
 * at { blockTag: event.blockNumber } strictly outside Firestore transactions,
 * enforcing all 9 cross-validation checks and exact blockTimestamp equality.
 */
export async function preFetchAndValidateRegistration(
  rpcClient: RpcClient | undefined,
  contractAddress: string,
  event: DecodedEvent<'MedicineRegistered'>,
  eventBlockTimestampSec: number
): Promise<ValidatedMedicineRegistrationData> {
  if (!rpcClient) {
    throw new RpcVerificationError(
      'RPC client is required to pre-fetch immutable registration metadata for MedicineRegistered'
    );
  }

  const callData = MEDITRACE_STEP5_INTERFACE.encodeFunctionData('getMedicine', [
    event.args.gtin,
    event.args.serialNumber
  ]);

  let rawResult: string;
  try {
    rawResult = await executeRpcWithRetry(() =>
      rpcClient.provider.call({
        to: contractAddress.toLowerCase(),
        data: callData,
        blockTag: event.blockNumber
      })
    );
  } catch (err) {
    if (err instanceof RpcError) {
      throw err;
    }
    throw new RpcVerificationError(
      `Failed to query getMedicine at block ${event.blockNumber}: ${sanitizeErrorMessage(err)}`,
      err
    );
  }

  let medicine: {
    gtin: string;
    serialNumber: string;
    batchNumber: string;
    expiryDate: string;
    status: bigint | number;
    registeredBy: string;
    registeredAt: bigint | number;
  };
  try {
    const decoded = MEDITRACE_STEP5_INTERFACE.decodeFunctionResult('getMedicine', rawResult);
    medicine = decoded[0] as typeof medicine;
  } catch (err) {
    throw new RpcVerificationError(
      `Failed to decode getMedicine RPC response: ${sanitizeErrorMessage(err)}`,
      err
    );
  }

  // Check 1: GTIN cross-validation
  if (medicine.gtin !== event.args.gtin) {
    throw new RpcVerificationError('RPC GTIN does not match MedicineRegistered event GTIN');
  }

  // Check 2: SerialNumber cross-validation
  if (medicine.serialNumber !== event.args.serialNumber) {
    throw new RpcVerificationError(
      'RPC serialNumber does not match MedicineRegistered event serialNumber'
    );
  }

  // Check 3: RegisteredBy equals event manufacturer
  if (
    typeof medicine.registeredBy !== 'string' ||
    !ethers.isAddress(medicine.registeredBy) ||
    medicine.registeredBy.toLowerCase() !== event.args.manufacturer.toLowerCase()
  ) {
    throw new RpcVerificationError(
      'RPC registeredBy does not match MedicineRegistered event manufacturer'
    );
  }
  const registeredBy = medicine.registeredBy.toLowerCase();

  // Check 4: BatchNumber non-empty check
  if (typeof medicine.batchNumber !== 'string' || medicine.batchNumber.trim().length === 0) {
    throw new RpcVerificationError('RPC returned empty batchNumber');
  }
  const batchNumber = medicine.batchNumber;

  // Check 5: ExpiryDate strict calendar validation
  if (typeof medicine.expiryDate !== 'string') {
    throw new RpcVerificationError('RPC returned non-string expiryDate');
  }
  const expiryDate = medicine.expiryDate;
  let expiryTimestamp: number;
  try {
    expiryTimestamp = parseExpiryToEndOfDayTimestamp(expiryDate);
  } catch (err) {
    throw new RpcVerificationError('RPC returned invalid expiryDate calendar value', err);
  }

  // Check 6: Status & RegisteredAt validation + equality with canonical block timestamp
  const statusVal = Number(medicine.status);
  if (!Number.isInteger(statusVal) || statusVal < 1) {
    throw new RpcVerificationError('RPC returned Status.None for MedicineRegistered unit');
  }

  const registeredAt = Number(medicine.registeredAt);
  if (
    !Number.isSafeInteger(registeredAt) ||
    registeredAt <= 0 ||
    registeredAt > MAX_SAFE_EPOCH_SECONDS
  ) {
    throw new RpcVerificationError('RPC returned out-of-range registeredAt timestamp');
  }
  if (registeredAt !== eventBlockTimestampSec) {
    throw new RpcVerificationError(
      'RPC registeredAt timestamp does not match canonical event block timestamp'
    );
  }

  // Check 7: Recomputed medicineId matches event.args.medicineId
  const expectedMedicineId = deriveMedicineId(event.args.gtin, event.args.serialNumber);
  if (expectedMedicineId !== event.args.medicineId.toLowerCase()) {
    throw new RpcVerificationError(
      'Recomputed medicineId does not match MedicineRegistered event medicineId'
    );
  }

  // Check 8 & 9: Recompute batch keys from verified immutable data
  const mfrBatchKey = deriveMfrBatchKey(registeredBy, event.args.gtin, batchNumber);
  const globalBatchKey = deriveGlobalBatchKey(event.args.gtin, batchNumber);

  return {
    gtin: event.args.gtin,
    serialNumber: event.args.serialNumber,
    batchNumber,
    expiryDate,
    expiryTimestamp,
    registeredBy,
    registeredAt,
    mfrBatchKey,
    globalBatchKey
  };
}

/**
 * Verifies DefectReported calldata fallback using the complete 12-check verification contract
 * strictly outside Firestore transactions.
 * Matches reporter against tx.from (msg.sender emitted as reporter in MediTrace.sol#L926).
 */
export async function verifyDefectReportedCalldata(
  rpcClient: RpcClient | undefined,
  contractAddress: string,
  event: DecodedEvent<'DefectReported'>
): Promise<{ manufacturer: string }> {
  if (!rpcClient) {
    throw new CalldataVerificationError(
      'RPC client is required for DefectReported calldata fallback verification'
    );
  }

  const normalizedContract = contractAddress.toLowerCase();

  let tx: ethers.TransactionResponse | null;
  try {
    tx = await executeRpcWithRetry(() =>
      rpcClient.provider.getTransaction(event.transactionHash)
    );
  } catch (err) {
    if (err instanceof RpcError) {
      throw err;
    }
    throw new CalldataVerificationError(
      `Failed to fetch transaction for calldata fallback: ${sanitizeErrorMessage(err)}`,
      err
    );
  }

  // Gate 1: Transaction existence & hash match
  if (
    !tx ||
    typeof tx.hash !== 'string' ||
    tx.hash.toLowerCase() !== event.transactionHash.toLowerCase()
  ) {
    throw new CalldataVerificationError('Gate 1 failed: transaction missing or hash mismatch');
  }

  // Gate 2: Destination contract match
  if (!tx.to || tx.to.toLowerCase() !== normalizedContract) {
    throw new CalldataVerificationError('Gate 2 failed: transaction destination address mismatch');
  }

  // Gate 3: Transaction sender matches event reporter (msg.sender)
  if (
    typeof tx.from !== 'string' ||
    tx.from.toLowerCase() !== event.args.reporter.toLowerCase()
  ) {
    throw new CalldataVerificationError('Gate 3 failed: transaction sender mismatch');
  }

  let receipt: ethers.TransactionReceipt | null;
  try {
    receipt = await executeRpcWithRetry(() =>
      rpcClient.provider.getTransactionReceipt(event.transactionHash)
    );
  } catch (err) {
    if (err instanceof RpcError) {
      throw err;
    }
    throw new CalldataVerificationError(
      `Failed to fetch transaction receipt for calldata fallback: ${sanitizeErrorMessage(err)}`,
      err
    );
  }

  // Gate 4: Receipt existence & hash match
  if (
    !receipt ||
    typeof receipt.hash !== 'string' ||
    receipt.hash.toLowerCase() !== event.transactionHash.toLowerCase()
  ) {
    throw new CalldataVerificationError('Gate 4 failed: receipt missing or hash mismatch');
  }

  // Gate 5: Receipt status indicates success (1)
  if (receipt.status !== 1) {
    throw new CalldataVerificationError('Gate 5 failed: receipt status indicates reverted execution');
  }

  // Gate 6: Receipt blockNumber and blockHash match event metadata
  if (
    Number(receipt.blockNumber) !== event.blockNumber ||
    typeof receipt.blockHash !== 'string' ||
    receipt.blockHash.toLowerCase() !== event.blockHash.toLowerCase()
  ) {
    throw new CalldataVerificationError('Gate 6 failed: receipt block number or hash mismatch');
  }

  // Gate 7: Matching log index exists in receipt logs
  const matchingLog = Array.isArray(receipt.logs)
    ? receipt.logs.find((l) => l.index === event.logIndex)
    : undefined;
  if (!matchingLog) {
    throw new CalldataVerificationError('Gate 7 failed: log index not found in receipt');
  }

  // Gate 8: Matching log emitting address equals contractAddress
  if (
    typeof matchingLog.address !== 'string' ||
    matchingLog.address.toLowerCase() !== normalizedContract
  ) {
    throw new CalldataVerificationError('Gate 8 failed: log emitting address mismatch');
  }

  // Gate 9: Matching log decodes to DefectReported topic0
  let parsedLog: ethers.LogDescription | null;
  try {
    parsedLog = MEDITRACE_STEP5_INTERFACE.parseLog({
      topics: [...matchingLog.topics],
      data: matchingLog.data
    });
  } catch (err) {
    throw new CalldataVerificationError(
      `Gate 9 failed: receipt log parsing failed: ${sanitizeErrorMessage(err)}`,
      err
    );
  }

  if (
    !parsedLog ||
    parsedLog.name !== 'DefectReported' ||
    parsedLog.topic.toLowerCase() !== EVENT_TOPIC_HASHES.DefectReported.toLowerCase()
  ) {
    throw new CalldataVerificationError('Gate 9 failed: log topic0 is not DefectReported');
  }

  // Gate 10: Decoded log arguments strictly match canonical event arguments
  if (
    String(parsedLog.args.mfrBatchKey).toLowerCase() !== event.args.mfrBatchKey.toLowerCase() ||
    String(parsedLog.args.reporter).toLowerCase() !== event.args.reporter.toLowerCase() ||
    String(parsedLog.args.gtin) !== event.args.gtin ||
    String(parsedLog.args.batchNumber) !== event.args.batchNumber ||
    String(parsedLog.args.reason) !== event.args.reason ||
    String(parsedLog.args.evidenceURI) !== event.args.evidenceURI ||
    String(parsedLog.args.timestamp) !== String(event.args.timestamp)
  ) {
    throw new CalldataVerificationError(
      'Gate 10 failed: decoded log arguments do not match event'
    );
  }

  // Gate 11: Calldata selector equals reportDefect (0x2bda30d7) and args 1-4 match event
  if (
    typeof tx.data !== 'string' ||
    tx.data.length < 10 ||
    tx.data.slice(0, 10).toLowerCase() !== REPORT_DEFECT_SELECTOR
  ) {
    throw new CalldataVerificationError('Gate 11 failed: calldata selector mismatch');
  }

  let parsedTx: ethers.TransactionDescription | null;
  try {
    parsedTx = MEDITRACE_STEP5_INTERFACE.parseTransaction({ data: tx.data });
  } catch (err) {
    throw new CalldataVerificationError(
      `Gate 11 failed: calldata decoding failed: ${sanitizeErrorMessage(err)}`,
      err
    );
  }

  if (!parsedTx || parsedTx.name !== 'reportDefect' || parsedTx.args.length < 5) {
    throw new CalldataVerificationError('Gate 11 failed: calldata function or arity mismatch');
  }

  const [calldataMfr, calldataGtin, calldataBatch, calldataReason, calldataEvidence] = parsedTx.args;

  if (
    String(calldataGtin) !== event.args.gtin ||
    String(calldataBatch) !== event.args.batchNumber ||
    String(calldataReason) !== event.args.reason ||
    String(calldataEvidence) !== event.args.evidenceURI
  ) {
    throw new CalldataVerificationError('Gate 11 failed: calldata payload arguments mismatch');
  }

  // Gate 12: Parameter 0 is valid 20-byte address and keccak256(mfr, gtin, batch) === mfrBatchKey
  if (typeof calldataMfr !== 'string' || !ethers.isAddress(calldataMfr)) {
    throw new CalldataVerificationError('Gate 12 failed: calldata manufacturer address is invalid');
  }
  const normalizedMfr = calldataMfr.toLowerCase();
  const recomputedKey = deriveMfrBatchKey(normalizedMfr, event.args.gtin, event.args.batchNumber);
  if (recomputedKey !== event.args.mfrBatchKey.toLowerCase()) {
    throw new CalldataVerificationError('Gate 12 failed: cryptographic batch key mismatch');
  }

  return { manufacturer: normalizedMfr };
}
