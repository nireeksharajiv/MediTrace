/**
 * MediTrace Indexer Configuration Module
 */

export interface IndexerConfig {
  rpcUrl: string;
  chainId: number;
  contractAddress: string;
  finalityMode: 'FINALIZED_TAG' | 'CONFIRMATION_DEPTH';
  blockConfirmations: number;
  maxLagBlocks: number;
  staleTimeoutMs: number;
  pollIntervalMs: number;
  blockChunkSize: number;
  rpcTimeoutMs: number;
  rpcMaxRetries: number;
  rpcRetryDelayMs: number;
  reorgHistoryWindow?: number;
  firebaseProjectId?: string;
  serviceAccountPath?: string;
}

export class ConfigurationError extends Error {
  constructor(message: string) {
    super(`Indexer configuration error: ${message}`);
    this.name = 'ConfigurationError';
  }
}

/**
 * CHAIN_ID and CONTRACT_ADDRESS identify the deployment being indexed and
 * are required: there is no default, so the indexer can never silently
 * index a different deployment. For local development they must match the
 * "localhost" profile in blockchain/config/networks.json (see .env.example).
 */
function requireChainId(env: NodeJS.ProcessEnv): number {
  const raw = env.CHAIN_ID?.trim();

  if (!raw) {
    throw new ConfigurationError('CHAIN_ID is required (e.g. CHAIN_ID=31337 for the local Hardhat node).');
  }

  const chainId = Number(raw);

  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(chainId)) {
    throw new ConfigurationError(`CHAIN_ID must be a positive decimal integer, got "${raw}".`);
  }

  return chainId;
}

function requireContractAddress(env: NodeJS.ProcessEnv): string {
  const raw = env.CONTRACT_ADDRESS?.trim();

  if (!raw) {
    throw new ConfigurationError(
      'CONTRACT_ADDRESS is required. For the local Hardhat node use the "localhost" ' +
        'contractAddress from blockchain/config/networks.json.'
    );
  }

  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    throw new ConfigurationError(`CONTRACT_ADDRESS must be a 20-byte hex address, got "${raw}".`);
  }

  return raw;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): IndexerConfig {
  const chainId = requireChainId(env);
  const contractAddress = requireContractAddress(env);
  const finalityMode = (env.FINALITY_MODE === 'FINALIZED_TAG')
    ? 'FINALIZED_TAG'
    : 'CONFIRMATION_DEPTH';
  const maxLagBlocks = parseInt(env.MAX_LAG_BLOCKS || '12', 10);
  const rawReorgWindow = env.REORG_HISTORY_WINDOW
    ? parseInt(env.REORG_HISTORY_WINDOW, 10)
    : Math.max((Number.isSafeInteger(maxLagBlocks) && maxLagBlocks > 0 ? maxLagBlocks : 12) * 4, 256);

  return {
    rpcUrl: env.RPC_URL || 'http://127.0.0.1:8545',
    chainId,
    contractAddress,
    finalityMode,
    blockConfirmations: parseInt(env.BLOCK_CONFIRMATIONS || '1', 10),
    maxLagBlocks: Number.isSafeInteger(maxLagBlocks) && maxLagBlocks > 0 ? maxLagBlocks : 12,
    staleTimeoutMs: parseInt(env.STALE_TIMEOUT_MS || '900000', 10),
    pollIntervalMs: parseInt(env.POLL_INTERVAL_MS || '3000', 10),
    blockChunkSize: parseInt(env.BLOCK_CHUNK_SIZE || '500', 10),
    rpcTimeoutMs: parseInt(env.RPC_TIMEOUT_MS || '10000', 10),
    rpcMaxRetries: parseInt(env.RPC_MAX_RETRIES || '3', 10),
    rpcRetryDelayMs: parseInt(env.RPC_RETRY_DELAY_MS || '500', 10),
    reorgHistoryWindow: Number.isSafeInteger(rawReorgWindow) && rawReorgWindow > 0 ? rawReorgWindow : 256,
    firebaseProjectId: env.FIREBASE_PROJECT_ID,
    serviceAccountPath: env.GOOGLE_APPLICATION_CREDENTIALS
  };
}
