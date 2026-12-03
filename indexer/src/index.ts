/**
 * MediTrace Standalone Blockchain Event Indexer Daemon
 * Entry Point
 */

import { loadConfig } from './config/index.js';
import { createFirestoreService } from './firestore/index.js';
import {
  createEventIndexer,
  RecoveryRequiredError,
  ReorgDetectedError,
  type EventIndexerOrchestrator
} from './indexing/index.js';
import { createStateMaterializationEngine } from './materialization/index.js';
import {
  createRecoveryManager,
  RecoveryLeaseLostError,
  StaleRecoveryLeaseError
} from './recovery/index.js';
import { createRpcClient } from './rpc/index.js';
import { logError, logInfo } from './utils/index.js';

export async function runDaemon(): Promise<void> {
  logInfo('MediTrace Blockchain Event Indexer initializing...');
  const config = loadConfig();

  logInfo('Configuration loaded successfully', {
    chainId: config.chainId,
    contractAddress: config.contractAddress,
    finalityMode: config.finalityMode,
    pollIntervalMs: config.pollIntervalMs
  });

  const rpcClient = createRpcClient(config);
  const firestoreService = createFirestoreService({ config });
  const materializationEngine = createStateMaterializationEngine({
    db: firestoreService.getFirestore(),
    rpcClient,
    contractAddress: config.contractAddress,
    chainId: config.chainId
  });

  const rawStartBlock = process.env.START_BLOCK ? parseInt(process.env.START_BLOCK, 10) : 0;
  const startBlock = Number.isSafeInteger(rawStartBlock) && rawStartBlock >= 0 ? rawStartBlock : 0;
  const orchestrator: EventIndexerOrchestrator = createEventIndexer({
    config,
    rpcClient,
    firestoreService,
    materializationEngine,
    startBlock
  });
  const recoveryManager = createRecoveryManager({
    config,
    rpcClient,
    firestoreService,
    startBlock
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    shuttingDown = true;
    logInfo(`Received ${signal}. Stopping indexer daemon gracefully...`);
    void orchestrator.stop().finally(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await orchestrator.validateStartup();
  await recoveryManager.recoverIfNeeded();

  while (!shuttingDown) {
    try {
      await orchestrator.start();
      break;
    } catch (err: unknown) {
      if (shuttingDown) break;
      if (err instanceof ReorgDetectedError || err instanceof RecoveryRequiredError) {
        logInfo('Triggering automatic Step 7 reorg recovery before resuming ingestion...', {
          reason: err.message
        });
        try {
          await recoveryManager.executeRecovery(err.message);
        } catch (recErr: unknown) {
          if (
            recErr instanceof StaleRecoveryLeaseError ||
            recErr instanceof RecoveryLeaseLostError
          ) {
            logInfo('Another worker claimed recovery lease; checking checkpoint state...');
            await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
            await recoveryManager.recoverIfNeeded();
          } else {
            throw recErr;
          }
        }
        continue;
      }
      throw err;
    }
  }
}

export function main(): void {
  void runDaemon().catch((err) => {
    logError('Indexer daemon exited with fatal error', err);
    process.exit(1);
  });
}

// Execute when invoked directly
if (process.argv[1]?.endsWith('index.ts') || process.argv[1]?.endsWith('index.js')) {
  main();
}
