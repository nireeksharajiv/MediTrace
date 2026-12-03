/**
 * MediTrace Indexer RPC Provider and Network Validation Module
 */

import { ethers } from 'ethers';
import type { IndexerConfig } from '../config/index.js';
import { EVENT_TOPIC_HASHES } from '../contracts/index.js';
import { sleep, logWarn } from '../utils/index.js';

// =========================================
// CUSTOM RPC ERRORS
// =========================================

export class RpcError extends Error {
  declare public readonly cause?: unknown;
  public readonly kind?: RpcErrorKind;
  constructor(message: string, cause?: unknown, kind?: RpcErrorKind) {
    super(message);
    this.name = 'RpcError';
    this.kind = kind;
    if (cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: cause,
        enumerable: false,
        writable: true,
        configurable: true
      });
    }
  }
}

export class RpcAuthError extends RpcError {
  constructor(message: string, cause?: unknown) {
    super(message, cause, 'AUTH_ERROR');
    this.name = 'RpcAuthError';
  }
}

export class RpcRateLimitError extends RpcError {
  constructor(message: string, cause?: unknown) {
    super(message, cause, 'RATE_LIMIT');
    this.name = 'RpcRateLimitError';
  }
}

export class RpcTimeoutError extends RpcError {
  constructor(message: string, cause?: unknown) {
    super(message, cause, 'TIMEOUT');
    this.name = 'RpcTimeoutError';
  }
}

export class RpcNetworkError extends RpcError {
  constructor(message: string, cause?: unknown) {
    super(message, cause, 'NETWORK_ERROR');
    this.name = 'RpcNetworkError';
  }
}

export class ChainIdMismatchError extends RpcError {
  public readonly expectedChainId: number;
  public readonly actualChainId: number;

  constructor(expectedChainId: number, actualChainId: number, cause?: unknown) {
    super(
      `Chain ID mismatch: configured for chain ${expectedChainId}, but RPC connected to network with chain ID ${actualChainId}`,
      cause,
      'CHAIN_ID_MISMATCH'
    );
    this.name = 'ChainIdMismatchError';
    this.expectedChainId = expectedChainId;
    this.actualChainId = actualChainId;
  }
}

export class ContractNotFoundError extends RpcError {
  public readonly contractAddress: string;

  constructor(contractAddress: string, cause?: unknown) {
    super(
      `Contract not found at configured address ${contractAddress}. Address has no bytecode (EOA or un-deployed).`,
      cause,
      'CONTRACT_NOT_FOUND'
    );
    this.name = 'ContractNotFoundError';
    this.contractAddress = contractAddress;
  }
}

export class ContractInterfaceMismatchError extends RpcError {
  public readonly contractAddress: string;
  public readonly missingEvents: string[];

  constructor(contractAddress: string, missingEvents: string[], cause?: unknown) {
    super(
      `Contract at ${contractAddress} failed heuristic MediTrace event interface verification. Missing expected event topic constants in runtime bytecode: ${missingEvents.join(', ')}. Note: This is a heuristic verification and does not guarantee cryptographic identity. Proxy deployments require implementation slot resolution which is not resolved or verified in this phase.`,
      cause,
      'INTERFACE_MISMATCH'
    );
    this.name = 'ContractInterfaceMismatchError';
    this.contractAddress = contractAddress;
    this.missingEvents = missingEvents;
  }
}

// =========================================
// URL & ERROR MESSAGE SANITIZATION
// =========================================

/**
 * Sanitizes arbitrary error messages or strings by scrubbing sensitive credentials,
 * basic auth (username:password), query parameter keys, and path-based provider keys.
 */
export function sanitizeErrorMessage(input: unknown): string {
  if (input === null || input === undefined) {
    return '';
  }

  let text: string;
  if (typeof input === 'string') {
    text = input;
  } else if (input instanceof Error) {
    text = input.message;
  } else if (typeof input === 'object') {
    try {
      text = JSON.stringify(input);
    } catch {
      text = String(input);
    }
  } else {
    text = String(input);
  }

  // 1. Scrub basic auth credentials in URLs:
  //    http(s)://user:password@host -> http(s)://***:***@host
  //    http(s)://token@host -> http(s)://***@host
  text = text.replace(
    /(https?:\/\/)([^/\s:@]+)(?::([^/\s:@]*))?@/gi,
    (_match, protocol, _user, pass) => {
      return pass !== undefined ? `${protocol}***:***@` : `${protocol}***@`;
    }
  );

  // 2. Scrub sensitive query parameters: ?apiKey=xxx, &token=xxx, etc.
  text = text.replace(
    /([?&](?:apiKey|api-key|key|token|secret|access_token|auth)=)([^&\s'",)]+)/gi,
    '$1***'
  );

  // 3. Scrub path-based provider keys: e.g. /v2/<alchemy_key> or /v3/<infura_key>
  text = text.replace(
    /(\/(?:v[23]|api)\/)([a-zA-Z0-9_-]{16,})/gi,
    '$1[REDACTED]'
  );

  return text;
}

/**
 * Sanitizes RPC URLs by stripping credentials, API keys, and sensitive tokens
 */
export function sanitizeRpcUrl(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return '[INVALID_URL]';
  }

  try {
    const parsed = new URL(rawUrl);

    // 1. Redact username and password
    if (parsed.username) parsed.username = '***';
    if (parsed.password) parsed.password = '***';

    // 2. Redact sensitive query parameters
    const sensitiveKeys = ['key', 'apikey', 'api-key', 'token', 'secret', 'access_token', 'auth'];
    for (const [key] of parsed.searchParams.entries()) {
      if (sensitiveKeys.includes(key.toLowerCase())) {
        parsed.searchParams.set(key, '***');
      }
    }

    // 3. Redact path-based API keys (e.g. Alchemy /v2/<key> or Infura /v3/<key>)
    let clean = parsed.toString();
    clean = clean.replace(/\/(v[23])\/([a-zA-Z0-9_-]{16,})/g, (_m, p1) => `/${p1}/[REDACTED]`);

    return clean;
  } catch {
    return sanitizeErrorMessage(rawUrl);
  }
}

/**
 * Validates RPC URL format, ensuring valid HTTP/HTTPS protocol
 */
export function validateRpcUrl(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('RPC URL is required and cannot be empty.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (err) {
    throw new Error(`Malformed RPC URL: "${sanitizeRpcUrl(rawUrl)}". Must be a valid URL string.`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid RPC URL protocol: "${parsed.protocol}". Only "http:" and "https:" are supported. (URL: ${sanitizeRpcUrl(rawUrl)})`
    );
  }

  if (!parsed.hostname) {
    throw new Error(`Invalid RPC URL: missing hostname in "${sanitizeRpcUrl(rawUrl)}".`);
  }

  return parsed.toString();
}

// =========================================
// ERROR CLASSIFICATION & RETRY HANDLER
// =========================================

export type RpcErrorKind =
  | 'AUTH_ERROR'
  | 'RATE_LIMIT'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'CHAIN_ID_MISMATCH'
  | 'CONTRACT_NOT_FOUND'
  | 'INTERFACE_MISMATCH'
  | 'FATAL';

export function classifyRpcError(err: unknown): RpcErrorKind {
  if (err instanceof ChainIdMismatchError) return 'CHAIN_ID_MISMATCH';
  if (err instanceof ContractNotFoundError) return 'CONTRACT_NOT_FOUND';
  if (err instanceof ContractInterfaceMismatchError) return 'INTERFACE_MISMATCH';
  if (err instanceof RpcAuthError) return 'AUTH_ERROR';

  const anyErr = err as Record<string, unknown> | undefined;
  const status = anyErr?.status || (anyErr?.response as Record<string, unknown> | undefined)?.status || (anyErr?.info as Record<string, unknown> | undefined)?.responseStatus;
  const message = String(anyErr?.message || '').toLowerCase();
  const code = String(anyErr?.code || '').toUpperCase();

  // Authentication errors: 401, 403, unauthorized, forbidden, bad api key
  if (
    status === 401 ||
    status === 403 ||
    (typeof status === 'string' && (status.includes('401') || status.includes('403'))) ||
    message.includes('401 unauthorized') ||
    message.includes('403 forbidden') ||
    message.includes('unauthorized') ||
    message.includes('forbidden') ||
    message.includes('invalid api key') ||
    message.includes('bad auth') ||
    message.includes('project id')
  ) {
    return 'AUTH_ERROR';
  }

  // Rate limit errors: 429, too many requests, rate limit
  if (
    status === 429 ||
    (typeof status === 'string' && status.includes('429')) ||
    message.includes('429') ||
    message.includes('too many requests') ||
    message.includes('rate limit') ||
    message.includes('exceeded throughput')
  ) {
    return 'RATE_LIMIT';
  }

  // Timeout errors
  if (
    code === 'TIMEOUT' ||
    code === 'ETIMEDOUT' ||
    code === 'ABORT_ERR' ||
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('aborted')
  ) {
    return 'TIMEOUT';
  }

  // Transient network & server errors (502, 503, 504, ECONNREFUSED)
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ENOTFOUND' ||
    code === 'SERVER_ERROR' ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    message.includes('econnrefused') ||
    message.includes('bad gateway') ||
    message.includes('service unavailable')
  ) {
    return 'NETWORK_ERROR';
  }

  return 'FATAL';
}

export interface RetryOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  backoffMultiplier?: number;
  maxDelayMs?: number;
  onRetry?: (attempt: number, error: RpcError, delayMs: number) => void;
}

export async function executeRpcWithRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? 3;
  const initialDelayMs = options.initialDelayMs ?? 500;
  const backoffMultiplier = options.backoffMultiplier ?? 2;
  const maxDelayMs = options.maxDelayMs ?? 5000;

  let attempt = 0;
  let delay = initialDelayMs;

  while (true) {
    try {
      return await operation();
    } catch (err: unknown) {
      attempt++;
      const kind = classifyRpcError(err);

      // Halt immediately on authentication error
      if (kind === 'AUTH_ERROR') {
        const sanitizedMsg = sanitizeErrorMessage(err);
        throw new RpcAuthError(`Authentication failed with RPC provider: ${sanitizedMsg}`, err);
      }

      // Halt immediately on domain contract/network mismatches and fatal errors
      if (
        kind === 'CHAIN_ID_MISMATCH' ||
        kind === 'CONTRACT_NOT_FOUND' ||
        kind === 'INTERFACE_MISMATCH' ||
        kind === 'FATAL'
      ) {
        throw err;
      }

      // If maximum retry threshold reached, throw categorized typed error preserving original error internally as cause
      if (attempt > maxRetries) {
        const sanitizedMsg = sanitizeErrorMessage(err);
        if (kind === 'RATE_LIMIT') {
          throw new RpcRateLimitError(
            `Rate limit exceeded after ${maxRetries} retries: ${sanitizedMsg}`,
            err
          );
        }
        if (kind === 'TIMEOUT') {
          throw new RpcTimeoutError(
            `RPC request timed out after ${maxRetries} retries: ${sanitizedMsg}`,
            err
          );
        }
        throw new RpcNetworkError(
          `RPC network failure after ${maxRetries} retries: ${sanitizedMsg}`,
          err
        );
      }

      const sanitizedErrorMsg = sanitizeErrorMessage(err);
      if (options.onRetry) {
        // Construct a sanitized error representation retaining diagnostic info
        // while preventing credential leakage (no raw error or secret tokens exposed)
        const errRecord = err as unknown as Record<string, unknown>;
        const sanitizedCause = err instanceof Error
          ? Object.assign(new Error(sanitizedErrorMsg), {
              name: err.name,
              code: errRecord.code,
              status: errRecord.status
            })
          : undefined;

        let callbackError: RpcError;
        if (kind === 'RATE_LIMIT') {
          callbackError = new RpcRateLimitError(sanitizedErrorMsg, sanitizedCause);
        } else if (kind === 'TIMEOUT') {
          callbackError = new RpcTimeoutError(sanitizedErrorMsg, sanitizedCause);
        } else if (kind === 'NETWORK_ERROR') {
          callbackError = new RpcNetworkError(sanitizedErrorMsg, sanitizedCause);
        } else {
          callbackError = new RpcError(sanitizedErrorMsg, sanitizedCause, kind);
        }

        options.onRetry(attempt, callbackError, delay);
      } else {
        logWarn(`Transient RPC error on attempt ${attempt}/${maxRetries}. Retrying in ${delay}ms...`, {
          errorKind: kind,
          errorMessage: sanitizedErrorMsg
        });
      }

      await sleep(delay);
      delay = Math.min(delay * backoffMultiplier, maxDelayMs);
    }
  }
}

// =========================================
// RPC CLIENT INTERFACE & FACTORY
// =========================================

export interface NetworkValidationResult {
  chainId: number;
  chainName: string;
  contractAddress: string;
  blockNumber: number;
  bytecodeLength: number;
  verifiedEventsCount: number;
  interfaceVerification: 'HEURISTIC_TOPIC_MATCH';
  isCryptographicIdentityVerified: false;
  /**
   * Warning heuristic notice when bytecode length is unusually small (< 500 bytes).
   * Note: The 500-byte threshold is solely a warning heuristic, not reliable proxy detection.
   * Proxy implementations are NOT resolved or verified in this phase.
   */
  proxyNotice?: string;
  sanitizedRpcUrl: string;
}

export interface RpcClient {
  provider: ethers.JsonRpcProvider;
  sanitizedUrl: string;
  getNetwork(): Promise<ethers.Network>;
  getBlockNumber(): Promise<number>;
  getBlock(blockHashOrBlockTag: string | number): Promise<ethers.Block | null>;
  getCode(address: string, blockTag?: string | number): Promise<string>;
  send(method: string, params: Array<unknown>): Promise<unknown>;
  validateConnection(expectedChainId: number, contractAddress: string): Promise<NetworkValidationResult>;
}

export function createRpcClient(config: IndexerConfig): RpcClient {
  const validatedUrl = validateRpcUrl(config.rpcUrl);
  const sanitizedUrl = sanitizeRpcUrl(validatedUrl);

  const fetchReq = new ethers.FetchRequest(validatedUrl);
  fetchReq.timeout = config.rpcTimeoutMs ?? 10000;
  // Disable ethers default unbounded throttle loop so executeRpcWithRetry handles bounded retries
  fetchReq.retryFunc = async () => false;

  const network = new ethers.Network(
    config.chainId === 31337 ? 'hardhat' : (config.chainId === 11155111 ? 'sepolia' : 'custom'),
    config.chainId
  );

  const provider = new ethers.JsonRpcProvider(fetchReq, network, {
    staticNetwork: network,
    batchMaxCount: 1
  });

  const retryOpts: RetryOptions = {
    maxRetries: config.rpcMaxRetries ?? 3,
    initialDelayMs: config.rpcRetryDelayMs ?? 500
  };

  const client: RpcClient = {
    provider,
    sanitizedUrl,
    getNetwork: () => executeRpcWithRetry(() => provider.getNetwork(), retryOpts),
    getBlockNumber: async () => {
      const hex = (await executeRpcWithRetry(
        () => provider.send('eth_blockNumber', []),
        retryOpts
      )) as string;
      return parseInt(hex, 16);
    },
    getBlock: (tag: string | number) => executeRpcWithRetry(() => provider.getBlock(tag), retryOpts),
    getCode: (address: string, blockTag: string | number = 'latest') =>
      executeRpcWithRetry(async () => {
        const hexTag = typeof blockTag === 'number' ? '0x' + blockTag.toString(16) : blockTag;
        return (await provider.send('eth_getCode', [address.toLowerCase(), hexTag])) as string;
      }, retryOpts),
    send: (method: string, params: Array<unknown>) =>
      executeRpcWithRetry(() => provider.send(method, params), retryOpts),

    validateConnection: async (
      expectedChainId: number,
      contractAddress: string
    ): Promise<NetworkValidationResult> => {
      // 1. Validate contract address syntax
      if (!contractAddress || !ethers.isAddress(contractAddress)) {
        throw new Error(`Invalid contract address syntax: "${contractAddress}". Must be a valid 20-byte address.`);
      }

      // 2. Query node's actual chain ID via eth_chainId
      const rawChainIdHex = (await executeRpcWithRetry(
        () => provider.send('eth_chainId', []),
        retryOpts
      )) as string;

      const actualChainId = parseInt(rawChainIdHex, 16);
      if (actualChainId !== expectedChainId) {
        throw new ChainIdMismatchError(expectedChainId, actualChainId);
      }

      // 3. Query current block height
      const currentBlock = await executeRpcWithRetry(
        () => provider.getBlockNumber(),
        retryOpts
      );

      // 4. Verify contract bytecode existence
      const bytecode = await executeRpcWithRetry(
        () => provider.getCode(contractAddress),
        retryOpts
      );

      if (!bytecode || bytecode === '0x' || bytecode === '' || bytecode === '0x0') {
        throw new ContractNotFoundError(contractAddress);
      }

      // 5. Verify contract exposes expected MediTrace event interface
      const lowerBytecode = bytecode.toLowerCase();
      let verifiedEventsCount = 0;
      const missingEvents: string[] = [];

      for (const [eventName, topicHash] of Object.entries(EVENT_TOPIC_HASHES)) {
        const bareHash = topicHash.slice(2).toLowerCase();
        if (lowerBytecode.includes(bareHash)) {
          verifiedEventsCount++;
        } else {
          missingEvents.push(eventName);
        }
      }

      // 5. Heuristic check: verifies presence of compiled MediTrace event topic constants.
      // Limitation & Architectural Notes:
      // - This heuristic check confirms that the bytecode contains all 19 MediTrace event topic hashes,
      //   ensuring the deployed code was compiled with the expected event signatures.
      // - It does NOT constitute a cryptographic identity proof or formal proof of contract behavior.
      // - Direct bytecode code-hash comparison against compiler artifacts is non-trivial because:
      //   1. EIP-712 immutable variables: The EIP-712 domain separator name/version hashes are initialized
      //      into runtime bytecode at deploy time.
      //   2. Solc metadata hash: The compiler appends a CBOR metadata block at the bytecode tail which
      //      varies depending on build environment, path, and optimization settings.
      //   3. Proxy contracts: For upgradeable proxies (ERC-1967), the code at contractAddress is only the
      //      proxy dispatcher (~60-200 bytes). The 500-byte threshold is solely a warning heuristic, not reliable
      //      proxy detection. Proxy implementations are NOT resolved or verified in this phase.
      if (verifiedEventsCount < Object.keys(EVENT_TOPIC_HASHES).length) {
        throw new ContractInterfaceMismatchError(contractAddress, missingEvents);
      }

      const bytecodeLength = (bytecode.length - 2) / 2;
      const proxyNotice =
        bytecodeLength < 500
          ? 'Bytecode length is under 500 bytes (warning heuristic only, not reliable proxy detection). If this contract is an upgradeable proxy (e.g. ERC-1967), direct topic validation inspects proxy dispatcher code; proxy implementations are NOT resolved or verified in this phase.'
          : undefined;

      const chainName =
        actualChainId === 31337
          ? 'hardhat'
          : actualChainId === 11155111
            ? 'sepolia'
            : 'custom';

      return {
        chainId: actualChainId,
        chainName,
        contractAddress: contractAddress.toLowerCase(),
        blockNumber: currentBlock,
        bytecodeLength,
        verifiedEventsCount,
        interfaceVerification: 'HEURISTIC_TOPIC_MATCH',
        isCryptographicIdentityVerified: false,
        proxyNotice,
        sanitizedRpcUrl: sanitizedUrl
      };
    }
  };

  return client;
}
