/**
 * MediTrace Phase 3C — Step 6: RPC Block Scanning, Header Verification & Log Decoding
 */

import { ethers } from 'ethers';
import type { IndexerConfig } from '../config/index.js';
import { EVENT_TOPIC_HASHES } from '../contracts/index.js';
import { decodeEventLog, type DecodedEvent, type RawEventLog } from '../events/index.js';
import { MAX_SAFE_EPOCH_SECONDS } from '../firestore/index.js';
import { RpcAuthError, RpcNetworkError, RpcRateLimitError, RpcTimeoutError, sanitizeErrorMessage, type RpcClient } from '../rpc/index.js';
import { logWarn } from '../utils/index.js';
import {
  MalformedRpcResponseError,
  ProviderRangeLimitError,
  ReorgDetectedError,
  UnsupportedFinalityModeError,
  type BlockEventGroup,
  type VerifiedBlockHeader
} from './types.js';

export const ZERO_HASH_32 = '0x' + '0'.repeat(64);
const HEX_64_REGEX = /^0x[0-9a-f]{64}$/i;
const HEX_QUANTITY_REGEX = /^0x[0-9a-f]+$/i;
const DEFAULT_HEADER_FETCH_CONCURRENCY = 16;

export function parseNonNegativeSafeInt(value: unknown, fieldName: string): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new MalformedRpcResponseError(`Malformed ${fieldName}: invalid numeric integer.`);
    }
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (HEX_QUANTITY_REGEX.test(trimmed)) {
      const parsed = Number(BigInt(trimmed));
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new MalformedRpcResponseError(`Malformed ${fieldName}: hex integer out of safe range.`);
      }
      return parsed;
    }
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new MalformedRpcResponseError(`Malformed ${fieldName}: decimal integer out of safe range.`);
      }
      return parsed;
    }
  }
  throw new MalformedRpcResponseError(`Malformed ${fieldName}: expected non-negative integer or hex quantity.`);
}

export function validateBlockHeader(
  rawBlock: unknown,
  expectedNumber?: number
): VerifiedBlockHeader {
  if (!rawBlock || typeof rawBlock !== 'object') {
    throw new MalformedRpcResponseError('RPC getBlock returned null or non-object block header.');
  }
  const b = rawBlock as Record<string, unknown>;

  const number = parseNonNegativeSafeInt(b.number, 'block.number');
  if (expectedNumber !== undefined && number !== expectedNumber) {
    throw new MalformedRpcResponseError(
      `RPC getBlock returned block ${number}, expected block ${expectedNumber}.`
    );
  }

  if (typeof b.hash !== 'string' || !HEX_64_REGEX.test(b.hash)) {
    throw new MalformedRpcResponseError(`Block ${number} is missing a valid 32-byte block hash.`);
  }
  if (typeof b.parentHash !== 'string' || !HEX_64_REGEX.test(b.parentHash)) {
    throw new MalformedRpcResponseError(`Block ${number} is missing a valid 32-byte parentHash.`);
  }

  const timestamp = parseNonNegativeSafeInt(b.timestamp, 'block.timestamp');
  if (timestamp > MAX_SAFE_EPOCH_SECONDS) {
    throw new MalformedRpcResponseError(`Block ${number} timestamp exceeds MAX_SAFE_EPOCH_SECONDS.`);
  }

  return {
    number,
    hash: b.hash.toLowerCase(),
    parentHash: b.parentHash.toLowerCase(),
    timestamp
  };
}

export async function fetchAndVerifyBlock(
  rpcClient: RpcClient,
  blockNumber: number
): Promise<VerifiedBlockHeader> {
  const rawBlock = await rpcClient.getBlock(blockNumber);
  return validateBlockHeader(rawBlock, blockNumber);
}

function isUnsupportedFinalizedTagError(err: unknown): boolean {
  const visited = new Set<unknown>();
  const stack: unknown[] = [err];
  while (stack.length > 0 && visited.size < 8) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || visited.has(cur)) continue;
    visited.add(cur);
    const rec = cur as Record<string, unknown>;
    const msg = String(rec.message ?? rec.shortMessage ?? '').toLowerCase();
    const code = rec.code;
    if (
      msg.includes('invalid block tag') ||
      msg.includes('finalized') && (msg.includes('unsupported') || msg.includes('not support') || msg.includes('unknown block') || msg.includes('not found') || msg.includes('invalid')) ||
      code === -32602 ||
      code === 'INVALID_ARGUMENT'
    ) {
      return true;
    }
    if (rec.cause) stack.push(rec.cause);
    if (rec.error) stack.push(rec.error);
    if (rec.info) stack.push(rec.info);
  }
  return false;
}

export async function resolveSafeHeadBlock(
  rpcClient: RpcClient,
  config: IndexerConfig
): Promise<{ hasSafeBlocks: boolean; safeHead: number; latestBlock: number }> {
  if (config.finalityMode === 'FINALIZED_TAG') {
    let rawFinalized: unknown;
    try {
      rawFinalized = await rpcClient.getBlock('finalized');
    } catch (err: unknown) {
      if (isUnsupportedFinalizedTagError(err)) {
        throw new UnsupportedFinalityModeError(
          'FINALIZED_TAG finality mode is unsupported by the configured RPC node; use CONFIRMATION_DEPTH instead.',
          err
        );
      }
      throw err;
    }
    if (rawFinalized === null || rawFinalized === undefined) {
      throw new UnsupportedFinalityModeError(
        'FINALIZED_TAG finality mode returned null for "finalized" block; use CONFIRMATION_DEPTH instead.'
      );
    }
    const header = validateBlockHeader(rawFinalized);
    return {
      hasSafeBlocks: true,
      safeHead: header.number,
      latestBlock: header.number
    };
  }

  if (!Number.isSafeInteger(config.blockConfirmations) || config.blockConfirmations < 0) {
    throw new MalformedRpcResponseError(
      `Invalid blockConfirmations: ${String(config.blockConfirmations)}. Must be a non-negative safe integer.`
    );
  }

  const latestRaw = await rpcClient.getBlockNumber();
  const latestBlock = parseNonNegativeSafeInt(latestRaw, 'eth_blockNumber');
  const safeHead = latestBlock - config.blockConfirmations;

  if (safeHead < 0) {
    return { hasSafeBlocks: false, safeHead: 0, latestBlock };
  }

  return { hasSafeBlocks: true, safeHead, latestBlock };
}

/**
 * Fetches and cryptographically verifies contiguous parentHash chain linkage across
 * every block in [fromBlock .. toBlock] (protecting both empty and event-bearing blocks).
 */
export async function fetchAndVerifyHeaderChain(
  rpcClient: RpcClient,
  fromBlock: number,
  toBlock: number,
  expectedAnchorHash: string | null,
  concurrency = DEFAULT_HEADER_FETCH_CONCURRENCY
): Promise<{ headers: Map<number, VerifiedBlockHeader>; endBlock: VerifiedBlockHeader }> {
  if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock < 0 || toBlock < fromBlock) {
    throw new MalformedRpcResponseError(`Invalid block range [${fromBlock} .. ${toBlock}].`);
  }

  const normalizedConcurrency = Math.max(1, Math.min(concurrency, 64));
  const blockNumbers: number[] = [];
  for (let b = fromBlock; b <= toBlock; b++) {
    blockNumbers.push(b);
  }

  const headers = new Map<number, VerifiedBlockHeader>();
  for (let idx = 0; idx < blockNumbers.length; idx += normalizedConcurrency) {
    const slice = blockNumbers.slice(idx, idx + normalizedConcurrency);
    const fetched = await Promise.all(slice.map((b) => fetchAndVerifyBlock(rpcClient, b)));
    for (const header of fetched) {
      headers.set(header.number, header);
    }
  }

  const firstBlock = headers.get(fromBlock)!;
  if (fromBlock === 0) {
    if (firstBlock.parentHash !== ZERO_HASH_32) {
      throw new ReorgDetectedError('Genesis block 0 parentHash is non-zero.');
    }
    if (expectedAnchorHash !== null && firstBlock.hash !== expectedAnchorHash.toLowerCase()) {
      throw new ReorgDetectedError(
        `Genesis block 0 hash mismatch against stored anchor (got ${firstBlock.hash}).`
      );
    }
  } else {
    if (!expectedAnchorHash) {
      throw new MalformedRpcResponseError('expectedAnchorHash is required when fromBlock > 0.');
    }
    if (firstBlock.parentHash !== expectedAnchorHash.toLowerCase()) {
      throw new ReorgDetectedError(
        `Chain discontinuity at block ${fromBlock}: parentHash does not match anchor block ${fromBlock - 1}.`
      );
    }
  }

  for (let b = fromBlock + 1; b <= toBlock; b++) {
    const prev = headers.get(b - 1)!;
    const cur = headers.get(b)!;
    if (cur.parentHash !== prev.hash) {
      throw new ReorgDetectedError(
        `Chain discontinuity between block ${b - 1} and block ${b}: parentHash mismatch.`
      );
    }
  }

  return { headers, endBlock: headers.get(toBlock)! };
}

/**
 * Inspects errors (including Step 3 retry wrappers and causes) to detect provider
 * eth_getLogs block-range or response-size limit rejections.
 */
export function isProviderRangeLimitError(err: unknown): boolean {
  if (err instanceof RpcAuthError || err instanceof RpcTimeoutError || err instanceof RpcRateLimitError) {
    return false;
  }

  const visited = new Set<unknown>();
  const stack: unknown[] = [err];

  while (stack.length > 0 && visited.size < 12) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || visited.has(cur)) continue;
    visited.add(cur);

    const rec = cur as Record<string, unknown>;
    const status = rec.status ?? (rec.response as Record<string, unknown> | undefined)?.status;
    if (status === 413) {
      return true;
    }

    const code = rec.code;
    const msg = String(rec.message ?? rec.shortMessage ?? rec.responseBody ?? '').toLowerCase();

    const rangeTextMatch =
      msg.includes('exceed max block range') ||
      msg.includes('max block range') ||
      /block range.*(too wide|too large|exceed|limit)/.test(msg) ||
      msg.includes('query returned more than') ||
      /more than \d+ results/.test(msg) ||
      msg.includes('log response size exceeded') ||
      msg.includes('too many logs') ||
      msg.includes('maximum [from, to]') ||
      msg.includes('eth_getlogs is limited');

    if (rangeTextMatch) {
      return true;
    }

    if ((code === -32005 || code === -32602 || code === -32600) && (msg.includes('range') || msg.includes('limit') || msg.includes('results') || msg.includes('logs') || msg.includes('size'))) {
      return true;
    }

    if (rec.cause) stack.push(rec.cause);
    if (rec.error) stack.push(rec.error);
    if (rec.info) stack.push(rec.info);
  }

  return false;
}

export async function fetchLogsWithAdaptiveSplit(
  rpcClient: RpcClient,
  contractAddress: string,
  fromBlock: number,
  toBlock: number
): Promise<unknown[]> {
  const filter = {
    address: contractAddress.toLowerCase(),
    fromBlock: '0x' + fromBlock.toString(16),
    toBlock: '0x' + toBlock.toString(16),
    topics: [Object.values(EVENT_TOPIC_HASHES)]
  };

  let rawResult: unknown;
  try {
    rawResult = await rpcClient.send('eth_getLogs', [filter]);
  } catch (err: unknown) {
    // Re-check RpcNetworkError wrapper because Step 3 wraps SERVER_ERROR provider range errors in RpcNetworkError
    if (isProviderRangeLimitError(err)) {
      if (fromBlock >= toBlock) {
        throw new ProviderRangeLimitError(
          `Single block ${fromBlock} exceeded RPC provider eth_getLogs size/count limit: ${sanitizeErrorMessage(err)}`,
          err
        );
      }
      const mid = Math.floor((fromBlock + toBlock) / 2);
      const left = await fetchLogsWithAdaptiveSplit(rpcClient, contractAddress, fromBlock, mid);
      const right = await fetchLogsWithAdaptiveSplit(rpcClient, contractAddress, mid + 1, toBlock);
      return [...left, ...right];
    }
    throw err;
  }

  if (!Array.isArray(rawResult)) {
    throw new MalformedRpcResponseError(
      `RPC eth_getLogs returned non-array response for blocks [${fromBlock} .. ${toBlock}].`
    );
  }

  return rawResult;
}

export function normalizeRawRpcLog(raw: unknown): RawEventLog & { removed: boolean } {
  if (!raw || typeof raw !== 'object') {
    throw new MalformedRpcResponseError('eth_getLogs returned null or non-object log entry.');
  }
  const l = raw as Record<string, unknown>;

  if (l.removed === true) {
    throw new ReorgDetectedError('RPC returned a removed=true log indicating chain reorganization.');
  }
  if (l.removed !== undefined && typeof l.removed !== 'boolean') {
    throw new MalformedRpcResponseError('eth_getLogs log entry contains invalid removed flag.');
  }

  const blockNumber = parseNonNegativeSafeInt(l.blockNumber, 'log.blockNumber');
  const transactionIndex = parseNonNegativeSafeInt(l.transactionIndex, 'log.transactionIndex');
  const logIndex = parseNonNegativeSafeInt(l.logIndex, 'log.logIndex');

  if (typeof l.blockHash !== 'string' || !HEX_64_REGEX.test(l.blockHash)) {
    throw new MalformedRpcResponseError('eth_getLogs log entry is missing valid 32-byte blockHash.');
  }
  if (typeof l.transactionHash !== 'string' || !HEX_64_REGEX.test(l.transactionHash)) {
    throw new MalformedRpcResponseError('eth_getLogs log entry is missing valid 32-byte transactionHash.');
  }
  if (!Array.isArray(l.topics)) {
    throw new MalformedRpcResponseError('eth_getLogs log entry topics must be an array.');
  }
  for (const t of l.topics) {
    if (typeof t !== 'string' || !HEX_64_REGEX.test(t)) {
      throw new MalformedRpcResponseError('eth_getLogs log entry contains malformed topic.');
    }
  }
  if (typeof l.data !== 'string') {
    throw new MalformedRpcResponseError('eth_getLogs log entry data must be a string.');
  }
  if (l.address !== undefined && (typeof l.address !== 'string' || !ethers.isAddress(l.address))) {
    throw new MalformedRpcResponseError('eth_getLogs log entry contains invalid emitting address.');
  }

  return {
    address: typeof l.address === 'string' ? l.address.toLowerCase() : undefined,
    blockHash: l.blockHash.toLowerCase(),
    blockNumber,
    transactionHash: l.transactionHash.toLowerCase(),
    transactionIndex,
    logIndex,
    topics: l.topics.map((t) => t.toLowerCase()),
    data: l.data,
    removed: Boolean(l.removed)
  };
}

export function sortDecodedEventsDeterministically(events: DecodedEvent[]): DecodedEvent[] {
  return [...events].sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) return a.blockNumber - b.blockNumber;
    if (a.transactionIndex !== b.transactionIndex) return a.transactionIndex - b.transactionIndex;
    if (a.logIndex !== b.logIndex) return a.logIndex - b.logIndex;
    return a.eventId.localeCompare(b.eventId);
  });
}

export function decodeAndVerifyRangeLogs(
  rawLogs: unknown[],
  headers: Map<number, VerifiedBlockHeader>,
  contractAddress: string,
  chainId: number
): {
  blockGroups: BlockEventGroup[];
  decodedEvents: DecodedEvent[];
  ignoredUnsupportedCount: number;
} {
  const normalizedContract = contractAddress.toLowerCase();
  const decoded: DecodedEvent[] = [];
  let ignoredUnsupportedCount = 0;

  for (const raw of rawLogs) {
    const normalized = normalizeRawRpcLog(raw);
    const header = headers.get(normalized.blockNumber);
    if (!header) {
      throw new ReorgDetectedError(
        `eth_getLogs returned log for block ${normalized.blockNumber} outside requested range.`
      );
    }
    if (normalized.blockHash !== header.hash) {
      throw new ReorgDetectedError(
        `Log blockHash mismatch at block ${normalized.blockNumber}: log does not belong to verified canonical header.`
      );
    }

    const res = decodeEventLog(normalized, {
      chainId,
      expectedContractAddress: normalizedContract
    });

    if (!res.success) {
      if (res.reason === 'UNSUPPORTED_EVENT') {
        ignoredUnsupportedCount++;
        logWarn('Ignoring unsupported event topic from contract logs', {
          blockNumber: normalized.blockNumber,
          transactionHash: normalized.transactionHash,
          logIndex: normalized.logIndex,
          topic0: normalized.topics[0]
        });
        continue;
      }
      throw new MalformedRpcResponseError(
        `Failed to decode contract log at block ${normalized.blockNumber} logIndex ${normalized.logIndex} (${res.reason}): ${res.message}`
      );
    }

    decoded.push(res.event);
  }

  const sorted = sortDecodedEventsDeterministically(decoded);
  const blockGroups: BlockEventGroup[] = [];

  for (const ev of sorted) {
    const header = headers.get(ev.blockNumber)!;
    const lastGroup = blockGroups[blockGroups.length - 1];
    if (lastGroup && lastGroup.blockNumber === ev.blockNumber) {
      lastGroup.events.push(ev);
    } else {
      blockGroups.push({
        blockNumber: ev.blockNumber,
        blockHash: header.hash,
        timestamp: header.timestamp,
        events: [ev]
      });
    }
  }

  return {
    blockGroups,
    decodedEvents: sorted,
    ignoredUnsupportedCount
  };
}
