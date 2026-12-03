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

export function loadConfig(): IndexerConfig {
  const chainId = parseInt(process.env.CHAIN_ID || '31337', 10);
  const finalityMode = (process.env.FINALITY_MODE === 'FINALIZED_TAG')
    ? 'FINALIZED_TAG'
    : 'CONFIRMATION_DEPTH';
  const maxLagBlocks = parseInt(process.env.MAX_LAG_BLOCKS || '12', 10);
  const rawReorgWindow = process.env.REORG_HISTORY_WINDOW
    ? parseInt(process.env.REORG_HISTORY_WINDOW, 10)
    : Math.max((Number.isSafeInteger(maxLagBlocks) && maxLagBlocks > 0 ? maxLagBlocks : 12) * 4, 256);

  return {
    rpcUrl: process.env.RPC_URL || 'http://127.0.0.1:8545',
    chainId: Number.isSafeInteger(chainId) && chainId > 0 ? chainId : 31337,
    contractAddress: process.env.CONTRACT_ADDRESS || '0x5FbDB2315678afecb367f032d93F642f64180aa3',
    finalityMode,
    blockConfirmations: parseInt(process.env.BLOCK_CONFIRMATIONS || '1', 10),
    maxLagBlocks: Number.isSafeInteger(maxLagBlocks) && maxLagBlocks > 0 ? maxLagBlocks : 12,
    staleTimeoutMs: parseInt(process.env.STALE_TIMEOUT_MS || '900000', 10),
    pollIntervalMs: parseInt(process.env.POLL_INTERVAL_MS || '3000', 10),
    blockChunkSize: parseInt(process.env.BLOCK_CHUNK_SIZE || '500', 10),
    rpcTimeoutMs: parseInt(process.env.RPC_TIMEOUT_MS || '10000', 10),
    rpcMaxRetries: parseInt(process.env.RPC_MAX_RETRIES || '3', 10),
    rpcRetryDelayMs: parseInt(process.env.RPC_RETRY_DELAY_MS || '500', 10),
    reorgHistoryWindow: Number.isSafeInteger(rawReorgWindow) && rawReorgWindow > 0 ? rawReorgWindow : 256,
    firebaseProjectId: process.env.FIREBASE_PROJECT_ID,
    serviceAccountPath: process.env.GOOGLE_APPLICATION_CREDENTIALS
  };
}
