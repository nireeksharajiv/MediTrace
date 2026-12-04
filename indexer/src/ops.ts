/**
 * Operator commands for the indexer's Firestore read model.
 *
 *   npm run verify                       compare Firestore with on-chain state
 *   npm run lookup -- <gtin> <serial>     resolve a scan exactly as clients should
 *   npm run resume                       resume a HALTED checkpoint (keeps progress)
 *   npm run backfill-lookup              index existing units into medicine_lookup
 *
 * Uses the same configuration (environment) as the indexer daemon.
 */

import { loadConfig } from './config/index.js';
import { createFirestoreService } from './firestore/index.js';
import { resumeHaltedCheckpoint } from './indexing/index.js';
import {
  backfillMedicineLookup,
  resolveMedicineVerification,
  verifyAgainstChain
} from './readModel/index.js';
import { createRpcClient } from './rpc/index.js';
import { logError } from './utils/index.js';

const USAGE = 'Usage: tsx src/ops.ts <verify | lookup <gtin> <serial> | resume-halted | backfill-lookup>';

export async function runOps(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if (!command) {
    console.error(USAGE);
    return 2;
  }

  const config = loadConfig();
  const firestoreService = createFirestoreService({ config });
  const db = firestoreService.getFirestore();
  const scope = { chainId: config.chainId, contractAddress: config.contractAddress };
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

  switch (command) {
    case 'verify': {
      const report = await verifyAgainstChain(db, createRpcClient(config), scope);
      print(report);
      return report.ok ? 0 : 1;
    }
    case 'lookup': {
      const [gtin, serialNumber] = args;
      if (!gtin || !serialNumber) {
        console.error(USAGE);
        return 2;
      }
      print(await resolveMedicineVerification(db, { gtin, serialNumber }, scope));
      return 0;
    }
    case 'resume-halted': {
      const outcome = await resumeHaltedCheckpoint(firestoreService, config.chainId, config.contractAddress);
      print(
        outcome.action === 'RESUMED'
          ? { action: outcome.action, lastIndexedBlock: outcome.checkpoint.lastIndexedBlock }
          : outcome
      );
      return outcome.action === 'NO_CHECKPOINT' ? 1 : 0;
    }
    case 'backfill-lookup': {
      print(await backfillMedicineLookup(db, scope));
      return 0;
    }
    default:
      console.error(USAGE);
      return 2;
  }
}

if (process.argv[1]?.endsWith('ops.ts') || process.argv[1]?.endsWith('ops.js')) {
  runOps(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      logError('Operator command failed', err);
      process.exit(1);
    }
  );
}
