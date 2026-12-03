/**
 * MediTrace Event Decoding, Typed Normalization, and Identifier Generation
 */

import { ethers } from 'ethers';
import {
  mediTraceInterface,
  type MediTraceEventName,
  TOPIC_HASH_TO_EVENT_NAME
} from '../contracts/index.js';

export interface RawEventLog {
  address?: string;
  transactionHash: string;
  transactionIndex: number;
  blockHash: string;
  blockNumber: number;
  logIndex: number;
  topics: readonly string[];
  data: string;
}

export interface DefectReportedArgs {
  mfrBatchKey: string;
  reporter: string;
  gtin: string;
  batchNumber: string;
  reason: string;
  evidenceURI: string;
  timestamp: string;
}

export interface DistributorAuthorizedArgs {
  distributor: string;
}

export interface DistributorRevokedArgs {
  distributor: string;
}

export interface GlobalBatchQuarantineLiftedArgs {
  globalBatchKey: string;
  gtin: string;
  batchNumber: string;
  reason: string;
  initiator: string;
  timestamp: string;
}

export interface GlobalBatchQuarantinedArgs {
  globalBatchKey: string;
  gtin: string;
  batchNumber: string;
  reason: string;
  initiator: string;
  timestamp: string;
}

export interface GlobalBatchRecalledArgs {
  globalBatchKey: string;
  gtin: string;
  batchNumber: string;
  reason: string;
  initiator: string;
  timestamp: string;
}

export interface ManufacturerAuthorizedArgs {
  manufacturer: string;
}

export interface ManufacturerRevokedArgs {
  manufacturer: string;
}

export interface MedicineDispatchedArgs {
  medicineId: string;
  manufacturer: string;
  distributor: string;
}

export interface MedicineQuarantineLiftedArgs {
  medicineId: string;
  gtin: string;
  serialNumber: string;
  reason: string;
  initiator: string;
  timestamp: string;
}

export interface MedicineQuarantinedArgs {
  medicineId: string;
  gtin: string;
  serialNumber: string;
  reason: string;
  initiator: string;
  timestamp: string;
}

export interface MedicineRecalledArgs {
  medicineId: string;
  gtin: string;
  serialNumber: string;
  reason: string;
  initiator: string;
  timestamp: string;
}

export interface MedicineReceivedArgs {
  medicineId: string;
  distributor: string;
}

export interface MedicineReceivedUnderSafetyHoldArgs {
  medicineId: string;
  distributor: string;
  effectiveSafetyStatus: number;
  reason: string;
  timestamp: string;
}

export interface MedicineRegisteredArgs {
  medicineId: string;
  gtin: string;
  serialNumber: string;
  manufacturer: string;
}

export interface MfrBatchQuarantineLiftedArgs {
  mfrBatchKey: string;
  manufacturer: string;
  gtin: string;
  batchNumber: string;
  reason: string;
  initiator: string;
  timestamp: string;
}

export interface MfrBatchQuarantinedArgs {
  mfrBatchKey: string;
  manufacturer: string;
  gtin: string;
  batchNumber: string;
  reason: string;
  initiator: string;
  timestamp: string;
}

export interface MfrBatchRecalledArgs {
  mfrBatchKey: string;
  manufacturer: string;
  gtin: string;
  batchNumber: string;
  reason: string;
  initiator: string;
  timestamp: string;
}

export interface TransferAuthorizationUsedArgs {
  manufacturer: string;
  distributor: string;
  nonce: string;
}

export interface MediTraceEventArgsMap {
  DefectReported: DefectReportedArgs;
  DistributorAuthorized: DistributorAuthorizedArgs;
  DistributorRevoked: DistributorRevokedArgs;
  GlobalBatchQuarantineLifted: GlobalBatchQuarantineLiftedArgs;
  GlobalBatchQuarantined: GlobalBatchQuarantinedArgs;
  GlobalBatchRecalled: GlobalBatchRecalledArgs;
  ManufacturerAuthorized: ManufacturerAuthorizedArgs;
  ManufacturerRevoked: ManufacturerRevokedArgs;
  MedicineDispatched: MedicineDispatchedArgs;
  MedicineQuarantineLifted: MedicineQuarantineLiftedArgs;
  MedicineQuarantined: MedicineQuarantinedArgs;
  MedicineRecalled: MedicineRecalledArgs;
  MedicineReceived: MedicineReceivedArgs;
  MedicineReceivedUnderSafetyHold: MedicineReceivedUnderSafetyHoldArgs;
  MedicineRegistered: MedicineRegisteredArgs;
  MfrBatchQuarantineLifted: MfrBatchQuarantineLiftedArgs;
  MfrBatchQuarantined: MfrBatchQuarantinedArgs;
  MfrBatchRecalled: MfrBatchRecalledArgs;
  TransferAuthorizationUsed: TransferAuthorizationUsedArgs;
}

export interface DecodedEvent<N extends MediTraceEventName = MediTraceEventName> {
  eventId: string;
  eventName: N;
  signature: string;
  topic0: string;
  chainId: number;
  contractAddress: string;
  blockHash: string;
  blockNumber: number;
  transactionHash: string;
  transactionIndex: number;
  logIndex: number;
  args: MediTraceEventArgsMap[N];
  indexedParams: Record<string, unknown>;
  nonIndexedParams: Record<string, unknown>;
  entityKeys: string[];
}

export type DecodeErrorReason =
  | 'MISSING_METADATA'
  | 'INVALID_TOPICS'
  | 'EMPTY_TOPICS'
  | 'INVALID_DATA'
  | 'ADDRESS_MISMATCH'
  | 'UNSUPPORTED_EVENT'
  | 'DECODE_FAILED';

export type EventDecodeResult =
  | { success: true; event: DecodedEvent }
  | { success: false; reason: DecodeErrorReason; message: string };

export interface DecodeEventContext {
  chainId: number;
  expectedContractAddress?: string;
}

const HEX_64_REGEX = /^0x[0-9a-fA-F]{64}$/i;

/**
 * Validates and computes deterministic event ID using exactly:
 * `chainId_contractAddress_blockHash_txHash_logIndex`
 */
export function computeEventId(
  chainId: number,
  contractAddress: string,
  blockHash: string,
  txHash: string,
  logIndex: number
): string {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`Invalid chainId: ${chainId}. Must be a positive integer.`);
  }

  const normalizedAddress = typeof contractAddress === 'string' ? contractAddress.toLowerCase() : '';
  if (!normalizedAddress || !ethers.isAddress(normalizedAddress)) {
    throw new Error(`Invalid contractAddress: ${contractAddress}. Must be a valid 20-byte address.`);
  }

  if (!blockHash || typeof blockHash !== 'string' || !HEX_64_REGEX.test(blockHash)) {
    throw new Error(`Invalid blockHash: ${blockHash}. Must be a 32-byte hex string.`);
  }

  if (!txHash || typeof txHash !== 'string' || !HEX_64_REGEX.test(txHash)) {
    throw new Error(`Invalid txHash: ${txHash}. Must be a 32-byte hex string.`);
  }

  if (!Number.isSafeInteger(logIndex) || logIndex < 0) {
    throw new Error(`Invalid logIndex: ${logIndex}. Must be a non-negative integer.`);
  }

  return `${chainId}_${contractAddress.toLowerCase()}_${blockHash.toLowerCase()}_${txHash.toLowerCase()}_${logIndex}`;
}

/**
 * Normalizes values without losing precision or address casing consistency
 */
export function normalizeParamValue(value: unknown, paramType: string): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (paramType === 'address' && typeof value === 'string') {
    return value.toLowerCase();
  }

  if (paramType === 'bytes32' && typeof value === 'string') {
    return value.toLowerCase();
  }

  if (paramType === 'uint8') {
    return Number(value);
  }

  if (paramType.startsWith('uint') || paramType.startsWith('int')) {
    // Preserve full precision for uint256 / int256 as decimal string
    return value.toString();
  }

  if (paramType === 'bool') {
    return Boolean(value);
  }

  if (paramType === 'string') {
    return String(value);
  }

  return value;
}

/**
 * Extracts searchable entity keys for graph/indexed queries
 */
export function extractEntityKeys(
  eventName: MediTraceEventName,
  args: Record<string, unknown>
): string[] {
  const keys = new Set<string>();

  if (typeof args.medicineId === 'string') {
    keys.add(`medicine:${args.medicineId.toLowerCase()}`);
  }
  if (typeof args.mfrBatchKey === 'string') {
    keys.add(`mfrBatch:${args.mfrBatchKey.toLowerCase()}`);
  }
  if (typeof args.globalBatchKey === 'string') {
    keys.add(`globalBatch:${args.globalBatchKey.toLowerCase()}`);
  }
  if (typeof args.manufacturer === 'string') {
    keys.add(`mfr:${args.manufacturer.toLowerCase()}`);
  }
  if (typeof args.distributor === 'string') {
    keys.add(`dist:${args.distributor.toLowerCase()}`);
  }
  if (typeof args.reporter === 'string') {
    keys.add(`reporter:${args.reporter.toLowerCase()}`);
  }
  if (typeof args.initiator === 'string') {
    keys.add(`initiator:${args.initiator.toLowerCase()}`);
  }
  if (typeof args.gtin === 'string' && typeof args.batchNumber === 'string') {
    keys.add(`batch:${args.gtin}:${args.batchNumber}`);
  }

  return Array.from(keys);
}

/**
 * Decodes a raw blockchain log into a typed DecodedEvent or returns structured failure
 */
export function decodeEventLog(
  rawLog: RawEventLog,
  context: DecodeEventContext
): EventDecodeResult {
  if (!rawLog) {
    return { success: false, reason: 'MISSING_METADATA', message: 'Log object is missing or null' };
  }

  // Validate blockNumber, transactionIndex, and logIndex as non-negative safe integers
  if (!Number.isSafeInteger(rawLog.blockNumber) || rawLog.blockNumber < 0) {
    return {
      success: false,
      reason: 'MISSING_METADATA',
      message: `Invalid blockNumber: ${rawLog.blockNumber}. Must be a non-negative safe integer.`
    };
  }

  if (!Number.isSafeInteger(rawLog.transactionIndex) || rawLog.transactionIndex < 0) {
    return {
      success: false,
      reason: 'MISSING_METADATA',
      message: `Invalid transactionIndex: ${rawLog.transactionIndex}. Must be a non-negative safe integer.`
    };
  }

  if (!Number.isSafeInteger(rawLog.logIndex) || rawLog.logIndex < 0) {
    return {
      success: false,
      reason: 'MISSING_METADATA',
      message: `Invalid logIndex: ${rawLog.logIndex}. Must be a non-negative safe integer.`
    };
  }

  // Validate blockHash and transactionHash using strict 32-byte hex regex
  if (!rawLog.blockHash || typeof rawLog.blockHash !== 'string' || !HEX_64_REGEX.test(rawLog.blockHash)) {
    return {
      success: false,
      reason: 'MISSING_METADATA',
      message: `Invalid blockHash: ${rawLog.blockHash}. Must be a 32-byte hex string.`
    };
  }

  if (!rawLog.transactionHash || typeof rawLog.transactionHash !== 'string' || !HEX_64_REGEX.test(rawLog.transactionHash)) {
    return {
      success: false,
      reason: 'MISSING_METADATA',
      message: `Invalid transactionHash: ${rawLog.transactionHash}. Must be a 32-byte hex string.`
    };
  }

  // Validate topics
  if (!Array.isArray(rawLog.topics)) {
    return { success: false, reason: 'INVALID_TOPICS', message: 'Topics must be an array' };
  }

  if (rawLog.topics.length === 0) {
    return { success: false, reason: 'EMPTY_TOPICS', message: 'Topics array cannot be empty' };
  }

  const topic0 = rawLog.topics[0]?.toLowerCase();
  if (!topic0 || !HEX_64_REGEX.test(topic0)) {
    return { success: false, reason: 'INVALID_TOPICS', message: 'topic0 must be a valid 32-byte hex string' };
  }

  // Validate data field
  if (typeof rawLog.data !== 'string' || !rawLog.data.startsWith('0x') || rawLog.data.length % 2 !== 0) {
    return { success: false, reason: 'INVALID_DATA', message: 'Data field must be a valid even-length hex string' };
  }

  // Validate contract address if present
  const logAddress = rawLog.address || context.expectedContractAddress;
  if (!logAddress || !ethers.isAddress(logAddress)) {
    return { success: false, reason: 'MISSING_METADATA', message: 'Log has missing or invalid contract address' };
  }

  if (
    context.expectedContractAddress &&
    logAddress.toLowerCase() !== context.expectedContractAddress.toLowerCase()
  ) {
    return {
      success: false,
      reason: 'ADDRESS_MISMATCH',
      message: `Log address ${logAddress} does not match expected address ${context.expectedContractAddress}`
    };
  }

  // Check if topic0 belongs to any supported MediTrace event
  const eventName = TOPIC_HASH_TO_EVENT_NAME[topic0];
  if (!eventName) {
    return {
      success: false,
      reason: 'UNSUPPORTED_EVENT',
      message: `Unsupported event topic0: ${topic0}`
    };
  }

  // Attempt parseLog using ethers v6 Interface
  try {
    const parsed = mediTraceInterface.parseLog({
      topics: [...rawLog.topics],
      data: rawLog.data
    });

    if (!parsed) {
      return {
        success: false,
        reason: 'DECODE_FAILED',
        message: `Failed to parse log with topic0 ${topic0}`
      };
    }

    const fragment = parsed.fragment;
    const normalizedArgs: Record<string, unknown> = {};
    const indexedParams: Record<string, unknown> = {};
    const nonIndexedParams: Record<string, unknown> = {};

    for (const input of fragment.inputs) {
      const rawVal = parsed.args[input.name];
      const normalized = normalizeParamValue(rawVal, input.type);
      normalizedArgs[input.name] = normalized;

      if (input.indexed) {
        indexedParams[input.name] = normalized;
      } else {
        nonIndexedParams[input.name] = normalized;
      }
    }

    const eventId = computeEventId(
      context.chainId,
      logAddress,
      rawLog.blockHash,
      rawLog.transactionHash,
      rawLog.logIndex
    );

    const entityKeys = extractEntityKeys(eventName, normalizedArgs);

    const decodedEvent: DecodedEvent = {
      eventId,
      eventName,
      signature: fragment.format('full'),
      topic0,
      chainId: context.chainId,
      contractAddress: logAddress.toLowerCase(),
      blockHash: rawLog.blockHash.toLowerCase(),
      blockNumber: rawLog.blockNumber,
      transactionHash: rawLog.transactionHash.toLowerCase(),
      transactionIndex: rawLog.transactionIndex,
      logIndex: rawLog.logIndex,
      args: normalizedArgs as unknown as MediTraceEventArgsMap[typeof eventName],
      indexedParams,
      nonIndexedParams,
      entityKeys
    };

    return {
      success: true,
      event: decodedEvent
    };
  } catch (err: unknown) {
    return {
      success: false,
      reason: 'DECODE_FAILED',
      message: `Log decoding failed: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

/**
 * Convenience helper returning DecodedEvent or null
 */
export function tryDecodeEventLog(
  rawLog: RawEventLog,
  context: DecodeEventContext
): DecodedEvent | null {
  const result = decodeEventLog(rawLog, context);
  return result.success ? result.event : null;
}
