/**
 * Operator resume for a HALTED checkpoint.
 *
 * HALTED means ingestion stopped on an error that needs human inspection.
 * Once the cause is fixed, the operator resumes with `npm run resume`.
 * Progress (lastIndexedBlock and its hash) is kept: ingestion continues from
 * the next block, and already-materialized events are skipped through their
 * receipts. Optimistic version control ensures nothing written concurrently
 * is overwritten. Only HALTED checkpoints are touched; RECOVERING is handled
 * by reorganization recovery.
 */

import type { FirestoreService, IndexerCheckpoint } from '../firestore/index.js';

export type ResumeOutcome =
  | { action: 'RESUMED'; checkpoint: IndexerCheckpoint }
  | { action: 'NOT_HALTED'; status: string }
  | { action: 'NO_CHECKPOINT' };

export async function resumeHaltedCheckpoint(
  firestoreService: FirestoreService,
  chainId: number,
  contractAddress: string
): Promise<ResumeOutcome> {
  const cp = await firestoreService.getCheckpoint(chainId, contractAddress);
  if (!cp) {
    return { action: 'NO_CHECKPOINT' };
  }
  if (cp.status !== 'HALTED') {
    return { action: 'NOT_HALTED', status: cp.status };
  }

  const { updatedAt: _ignored, ...rest } = cp;
  const checkpoint = await firestoreService.updateCheckpoint(
    {
      ...rest,
      status: 'SYNCED',
      consecutiveRpcErrors: 0,
      leaseOwnerId: null,
      leaseExpiresAt: null
    },
    cp.version
  );
  return { action: 'RESUMED', checkpoint };
}
