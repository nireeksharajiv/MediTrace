/**
 * MediTrace Phase 3C — Step 7: Resumable Blockchain Reorganization Recovery Manager
 */

import { randomUUID } from 'node:crypto';
import { FieldPath, Timestamp } from 'firebase-admin/firestore';
import {
  assertPreWriteLeaseUnexpired,
  COLLECTION_BLOCKCHAIN_EVENTS,
  COLLECTION_INDEXER_CHECKPOINTS,
  COLLECTION_RECOVERY_JOBS,
  computeCheckpointId,
  ConflictingEventError,
  evaluateRecoveryFencingInTx,
  SUBCOLLECTION_WORK_ITEMS,
  validateAndConvertTimestamp,
  type DeterministicOrderCursor,
  type IndexerCheckpoint,
  type RecoveryFencingToken,
  type RecoveryJobMetadata,
  type RecoveryPhase,
  type RecoveryPromoteCandidate,
  type RecoveryWorkItem
} from '../firestore/index.js';
import { IndexerHaltedError, ZERO_HASH_32 } from '../indexing/index.js';
import {
  COLLECTION_MATERIALIZED_EVENT_RECEIPTS,
  compareEventOrders
} from '../materialization/index.js';
import { fetchAndVerifyBlock } from '../indexing/index.js';
import { logError, logInfo, logWarn } from '../utils/index.js';
import { findCommonAncestorAndPlan, scanReplacementCandidates } from './ancestorResolver.js';
import {
  commitDeleteImmutableEntitiesBatch,
  commitStagedEntitiesBatch,
  computeWorkItemDocId,
  parseEntityTargetPath,
  REBUILD_ENTITY_COLLECTIONS,
  stageEntityRebuild
} from './entityRebuilder.js';
import {
  DeepReorgError,
  DEFAULT_RECOVERY_LEASE_DURATION_MS,
  DEFAULT_RECOVERY_RENEW_LEAD_MS,
  DEFAULT_RECOVERY_SAFETY_MARGIN_MS,
  DELETE_RECEIPT_PAGE_SIZE,
  DISCOVERY_PAGE_SIZE,
  MAX_ATOMIC_SWAP_ENTITIES,
  ORPHAN_EVENT_PAGE_SIZE,
  PROMOTE_PAGE_SIZE,
  RecoveryChainInconsistencyError,
  RecoveryCorruptionError,
  RecoveryError,
  RecoveryLeaseLostError,
  StaleRecoveryLeaseError,
  type RecoveryLeaseHandle,
  type RecoveryManager,
  type RecoveryManagerDeps,
  type RecoveryResult
} from './types.js';

function compareCursors(a: DeterministicOrderCursor, b: DeterministicOrderCursor): number {
  const orderCmp = compareEventOrders(a, b);
  if (orderCmp !== 0) return orderCmp;
  return a.eventId.localeCompare(b.eventId);
}

function getEffectiveRecoveryExpiryMs(
  leaseExpiresAt: Timestamp | null | undefined,
  updatedAt: Timestamp | null | undefined,
  fallbackDurationMs: number
): number {
  if (leaseExpiresAt && typeof leaseExpiresAt.toMillis === 'function') {
    return leaseExpiresAt.toMillis();
  }
  if (updatedAt && typeof updatedAt.toMillis === 'function') {
    return updatedAt.toMillis() + fallbackDurationMs;
  }
  return 0;
}

function mapFencingError(err: unknown): never {
  if (err instanceof Error && err.name === 'LeaseFencingError') {
    throw new RecoveryLeaseLostError(err.message, err);
  }
  throw err;
}

export function createRecoveryManagerImpl(deps: RecoveryManagerDeps): RecoveryManager {
  const {
    config,
    rpcClient,
    firestoreService,
    startBlock = 0,
    leaseDurationMs = DEFAULT_RECOVERY_LEASE_DURATION_MS,
    renewLeadMs = DEFAULT_RECOVERY_RENEW_LEAD_MS,
    safetyMarginMs = DEFAULT_RECOVERY_SAFETY_MARGIN_MS,
    headerConcurrency,
    nowMs = () => Date.now(),
    hooks
  } = deps;

  const chainId = config.chainId;
  const contractAddress = config.contractAddress.toLowerCase();
  const checkpointId = computeCheckpointId(chainId, contractAddress);
  const workerId = deps.workerId ?? `recovery-${randomUUID()}`;

  let activeInMemory = false;

  async function renewOrValidateLease(lease: RecoveryLeaseHandle): Promise<RecoveryLeaseHandle> {
    const remainingMs = lease.leaseExpiresAtMs - nowMs();
    if (remainingMs <= safetyMarginMs) {
      throw new RecoveryLeaseLostError(
        `Recovery lease is expired or within safety margin (${remainingMs}ms remaining).`
      );
    }
    if (remainingMs > renewLeadMs) {
      return lease;
    }

    const db = firestoreService.getFirestore();
    const cpRef = db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);
    const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(lease.jobId);

    const newExpiresMs = nowMs() + leaseDurationMs;
    const fencing: RecoveryFencingToken = {
      checkpointId,
      jobId: lease.jobId,
      expectedVersion: lease.checkpointVersion,
      leaseOwnerId: lease.workerId,
      safetyMarginMs,
      nowMs
    };

    try {
      const updatedCp = await db.runTransaction(async (tx) => {
        const [cpSnap, jobSnap] = await Promise.all([tx.get(cpRef), tx.get(jobRef)]);
        const leaseWindow = evaluateRecoveryFencingInTx(cpSnap, jobSnap, fencing);
        const cp = cpSnap.data() as IndexerCheckpoint;
        const job = jobSnap.data() as RecoveryJobMetadata;

        const nowTs = Timestamp.fromMillis(nowMs());
        const nextExpTs = Timestamp.fromMillis(newExpiresMs);
        const nextCp: IndexerCheckpoint = {
          ...cp,
          leaseOwnerId: lease.workerId,
          leaseExpiresAt: nextExpTs,
          version: cp.version + 1,
          updatedAt: nowTs
        };

        assertPreWriteLeaseUnexpired(leaseWindow);
        tx.set(cpRef, nextCp);
        tx.set(jobRef, {
          ...job,
          leaseOwnerId: lease.workerId,
          leaseExpiresAt: nextExpTs,
          updatedAt: nowTs
        });
        return nextCp;
      });

      return {
        jobId: lease.jobId,
        workerId: lease.workerId,
        checkpointVersion: updatedCp.version,
        leaseExpiresAtMs: newExpiresMs,
        checkpoint: updatedCp
      };
    } catch (err: unknown) {
      mapFencingError(err);
    }
  }

  async function transitionJobPhase(
    lease: RecoveryLeaseHandle,
    expectedFromPhase: RecoveryPhase,
    nextPhase: RecoveryPhase,
    patch?: Partial<RecoveryJobMetadata>
  ): Promise<void> {
    const db = firestoreService.getFirestore();
    const cpRef = db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);
    const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(lease.jobId);

    const fencing: RecoveryFencingToken = {
      checkpointId,
      jobId: lease.jobId,
      expectedVersion: lease.checkpointVersion,
      leaseOwnerId: lease.workerId,
      safetyMarginMs,
      nowMs
    };

    try {
      await db.runTransaction(async (tx) => {
        const [cpSnap, jobSnap] = await Promise.all([tx.get(cpRef), tx.get(jobRef)]);
        const leaseWindow = evaluateRecoveryFencingInTx(cpSnap, jobSnap, fencing);
        const job = jobSnap.data() as RecoveryJobMetadata;
        if (job.phase === nextPhase) {
          return;
        }
        if (job.phase !== expectedFromPhase) {
          throw new RecoveryCorruptionError(
            `Unexpected job phase "${job.phase}" when transitioning from "${expectedFromPhase}" to "${nextPhase}".`
          );
        }
        assertPreWriteLeaseUnexpired(leaseWindow);
        tx.set(jobRef, {
          ...job,
          ...patch,
          phase: nextPhase,
          updatedAt: Timestamp.fromMillis(nowMs())
        });
      });
    } catch (err: unknown) {
      mapFencingError(err);
    }

    if (hooks?.afterPhaseTransition) {
      await hooks.afterPhaseTransition(nextPhase, lease.jobId);
    }
  }

  async function haltCheckpointOnFatalRecoveryError(
    lease: RecoveryLeaseHandle | null,
    err: unknown
  ): Promise<void> {
    const db = firestoreService.getFirestore();
    const cpRef = db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);
    const errorDetail = err instanceof Error ? err.message : String(err);

    try {
      await db.runTransaction(async (tx) => {
        const cpSnap = await tx.get(cpRef);
        if (!cpSnap.exists) return;
        const cp = cpSnap.data() as IndexerCheckpoint;

        if (lease) {
          if (cp.version !== lease.checkpointVersion || cp.leaseOwnerId !== lease.workerId) {
            return;
          }
          const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(lease.jobId);
          const jobSnap = await tx.get(jobRef);
          if (jobSnap.exists) {
            const job = jobSnap.data() as RecoveryJobMetadata;
            tx.set(jobRef, {
              ...job,
              phase: 'HALTED',
              errorDetail,
              leaseOwnerId: null,
              leaseExpiresAt: null,
              updatedAt: Timestamp.fromMillis(nowMs())
            });
          }
        } else if (
          cp.leaseOwnerId &&
          cp.leaseOwnerId !== workerId &&
          getEffectiveRecoveryExpiryMs(cp.leaseExpiresAt, cp.updatedAt, leaseDurationMs) > nowMs()
        ) {
          return;
        }

        tx.set(cpRef, {
          ...cp,
          status: 'HALTED',
          leaseOwnerId: null,
          leaseExpiresAt: null,
          version: cp.version + 1,
          updatedAt: Timestamp.fromMillis(nowMs())
        });
      });
    } catch {
      // Preserve primary fatal error
    }
  }

  async function acquireOrCreateRecoveryJob(reason?: string): Promise<{
    lease: RecoveryLeaseHandle;
    job: RecoveryJobMetadata;
  }> {
    const db = firestoreService.getFirestore();
    const cpRef = db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);

    const initialCp = await firestoreService.getCheckpoint(chainId, contractAddress);
    if (!initialCp) {
      throw new RecoveryError('Cannot execute reorg recovery: checkpoint does not exist.');
    }
    if (initialCp.status === 'HALTED') {
      throw new IndexerHaltedError(
        'Cannot execute reorg recovery: checkpoint status is HALTED.'
      );
    }

    // If an active recovery job already exists, claim lease atomically on both checkpoint and job
    if (initialCp.activeRecoveryJobId) {
      const existingJobRef = db
        .collection(COLLECTION_RECOVERY_JOBS)
        .doc(initialCp.activeRecoveryJobId);

      const claimed = await db.runTransaction(async (tx) => {
        const [cpSnap, jobSnap] = await Promise.all([tx.get(cpRef), tx.get(existingJobRef)]);
        if (!cpSnap.exists) {
          throw new RecoveryError('Checkpoint vanished while claiming active recovery job.');
        }
        const cp = cpSnap.data() as IndexerCheckpoint;
        if (cp.status === 'HALTED') {
          throw new IndexerHaltedError('Checkpoint became HALTED while claiming recovery job.');
        }
        if (!cp.activeRecoveryJobId || cp.activeRecoveryJobId !== existingJobRef.id) {
          throw new StaleRecoveryLeaseError(
            'Active recovery job ID changed while attempting to claim recovery lease.'
          );
        }
        if (!jobSnap.exists) {
          throw new RecoveryCorruptionError(
            `Checkpoint references missing recovery job "${cp.activeRecoveryJobId}".`
          );
        }

        const job = jobSnap.data() as RecoveryJobMetadata;
        if (job.phase === 'HALTED') {
          throw new IndexerHaltedError(`Recovery job ${job.jobId} is HALTED: ${job.errorDetail ?? ''}`);
        }
        if (job.phase === 'COMPLETED') {
          throw new RecoveryCorruptionError(
            `Recovery job ${job.jobId} is already COMPLETED while checkpoint remains ${cp.status}.`
          );
        }

        const now = nowMs();
        const currentExpMs = getEffectiveRecoveryExpiryMs(
          cp.leaseExpiresAt ?? job.leaseExpiresAt,
          cp.updatedAt,
          leaseDurationMs
        );
        if (cp.leaseOwnerId && cp.leaseOwnerId !== workerId && currentExpMs > now) {
          throw new StaleRecoveryLeaseError(
            `Recovery job "${job.jobId}" is actively leased by another worker "${cp.leaseOwnerId}" until ${currentExpMs}.`
          );
        }

        const nextExpiresMs = now + leaseDurationMs;
        const nextExpTs = Timestamp.fromMillis(nextExpiresMs);
        const nowTs = Timestamp.fromMillis(now);

        const nextCp: IndexerCheckpoint = {
          ...cp,
          status: 'RECOVERING',
          leaseOwnerId: workerId,
          leaseExpiresAt: nextExpTs,
          version: cp.version + 1,
          updatedAt: nowTs
        };
        const nextJob: RecoveryJobMetadata = {
          ...job,
          leaseOwnerId: workerId,
          leaseExpiresAt: nextExpTs,
          updatedAt: nowTs
        };

        tx.set(cpRef, nextCp);
        tx.set(existingJobRef, nextJob);
        return {
          lease: {
            jobId: job.jobId,
            workerId,
            checkpointVersion: nextCp.version,
            leaseExpiresAtMs: nextExpiresMs,
            checkpoint: nextCp
          },
          job: nextJob
        };
      });

      logInfo('Resumed existing recovery job', {
        jobId: claimed.job.jobId,
        phase: claimed.job.phase,
        commonAncestorBlock: claimed.job.commonAncestorBlock,
        reason
      });

      return claimed;
    }

    // No active recovery job yet -> perform strictly read-only planning BEFORE creating job/writing DB
    const plan = await findCommonAncestorAndPlan({
      config,
      rpcClient,
      firestoreService,
      checkpoint: initialCp,
      startBlock,
      headerConcurrency
    });

    const newJobId = `reorg_${chainId}_${plan.commonAncestorBlock}_${plan.safeHeadBlock}_${randomUUID().slice(0, 8)}`;
    const newJobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(newJobId);

    const created = await db.runTransaction(async (tx) => {
      const cpSnap = await tx.get(cpRef);
      if (!cpSnap.exists) {
        throw new RecoveryError('Checkpoint vanished before initializing recovery job.');
      }
      const cp = cpSnap.data() as IndexerCheckpoint;
      if (cp.status === 'HALTED') {
        throw new IndexerHaltedError('Checkpoint is HALTED.');
      }
      if (cp.activeRecoveryJobId !== null) {
        throw new StaleRecoveryLeaseError(
          `Concurrent recovery job "${cp.activeRecoveryJobId}" already initialized by another worker.`
        );
      }

      const now = nowMs();
      const currentExpMs = getEffectiveRecoveryExpiryMs(
        cp.leaseExpiresAt,
        cp.updatedAt,
        leaseDurationMs
      );
      if (cp.leaseOwnerId && cp.leaseOwnerId !== workerId && currentExpMs > now) {
        throw new StaleRecoveryLeaseError(
          `Checkpoint lease is currently held by worker "${cp.leaseOwnerId}" until ${currentExpMs}.`
        );
      }
      if (cp.version !== initialCp.version) {
        throw new StaleRecoveryLeaseError(
          'Checkpoint version changed concurrently while planning recovery.'
        );
      }

      const nextExpiresMs = now + leaseDurationMs;
      const nowTs = Timestamp.fromMillis(now);
      const nextExpTs = Timestamp.fromMillis(nextExpiresMs);

      const newJob: RecoveryJobMetadata = {
        jobId: newJobId,
        chainId,
        contractAddress,
        checkpointId,
        phase: 'ORPHANING_EVENTS',
        commonAncestorBlock: plan.commonAncestorBlock,
        commonAncestorHash: plan.commonAncestorHash,
        commonAncestorTimestampSec: plan.commonAncestorTimestamp,
        targetSafeHead: plan.safeHeadBlock,
        restoreColdStart: plan.coldStartPreRange,
        restoreColdStartBlock: plan.preservedColdStartBlock,
        orphanEventsCursor: null,
        discoveryReceiptCursor: null,
        discoveryUnreceiptedCursor: null,
        orphanReceiptsDeleteCursor: null,
        promoteCursor: null,
        totalWorkItems: 0,
        completedWorkItems: 0,
        leaseOwnerId: workerId,
        leaseExpiresAt: nextExpTs,
        errorDetail: null,
        createdAt: nowTs,
        updatedAt: nowTs
      };

      const nextCp: IndexerCheckpoint = {
        ...cp,
        status: 'RECOVERING',
        activeRecoveryJobId: newJobId,
        leaseOwnerId: workerId,
        leaseExpiresAt: nextExpTs,
        version: cp.version + 1,
        updatedAt: nowTs
      };

      tx.create(newJobRef, newJob);
      tx.set(cpRef, nextCp);

      return {
        lease: {
          jobId: newJobId,
          workerId,
          checkpointVersion: nextCp.version,
          leaseExpiresAtMs: nextExpiresMs,
          checkpoint: nextCp
        },
        job: newJob
      };
    });

    logInfo('Initialized durable reorg recovery job', {
      jobId: created.job.jobId,
      commonAncestorBlock: created.job.commonAncestorBlock,
      targetSafeHead: created.job.targetSafeHead,
      reason
    });

    if (hooks?.afterPhaseTransition) {
      await hooks.afterPhaseTransition('ORPHANING_EVENTS', created.job.jobId);
    }

    return created;
  }

  async function runOrphaningEventsPhase(
    leaseRef: { current: RecoveryLeaseHandle }
  ): Promise<number> {
    const db = firestoreService.getFirestore();
    const cpRef = db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);
    const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(leaseRef.current.jobId);

    let orphanedCount = 0;
    let pageIdx = 0;

    while (true) {
      leaseRef.current = await renewOrValidateLease(leaseRef.current);
      if (hooks?.beforeOrphanEventsPage) {
        await hooks.beforeOrphanEventsPage(pageIdx);
      }

      const jobSnapBefore = await jobRef.get();
      if (!jobSnapBefore.exists) {
        throw new RecoveryCorruptionError(`Missing recovery job ${leaseRef.current.jobId}`);
      }
      const jobBefore = jobSnapBefore.data() as RecoveryJobMetadata;
      if (jobBefore.phase !== 'ORPHANING_EVENTS') {
        return orphanedCount;
      }

      let q: FirebaseFirestore.Query = db
        .collection(COLLECTION_BLOCKCHAIN_EVENTS)
        .where('chainId', '==', chainId)
        .where('contractAddress', '==', contractAddress)
        .where('blockNumber', '>', jobBefore.commonAncestorBlock)
        .where('canonical', '==', true)
        .orderBy('blockNumber', 'asc')
        .orderBy('transactionIndex', 'asc')
        .orderBy('logIndex', 'asc')
        .orderBy(FieldPath.documentId(), 'asc');

      if (jobBefore.orphanEventsCursor) {
        q = q.startAfter(
          jobBefore.orphanEventsCursor.blockNumber,
          jobBefore.orphanEventsCursor.transactionIndex,
          jobBefore.orphanEventsCursor.logIndex,
          jobBefore.orphanEventsCursor.eventId
        );
      }

      const snap = await q.limit(ORPHAN_EVENT_PAGE_SIZE).get();
      const fencing: RecoveryFencingToken = {
        checkpointId,
        jobId: leaseRef.current.jobId,
        expectedVersion: leaseRef.current.checkpointVersion,
        leaseOwnerId: leaseRef.current.workerId,
        safetyMarginMs,
        nowMs
      };

      const isFinalPage = snap.docs.length < ORPHAN_EVENT_PAGE_SIZE;
      let transitioned = false;

      try {
        await db.runTransaction(async (tx) => {
          const eventRefs = snap.docs.map((d) =>
            db.collection(COLLECTION_BLOCKCHAIN_EVENTS).doc(d.id)
          );
          const [cpSnap, jobSnap, ...evSnaps] = await Promise.all([
            tx.get(cpRef),
            tx.get(jobRef),
            ...eventRefs.map((r) => tx.get(r))
          ]);

          const leaseWindow = evaluateRecoveryFencingInTx(cpSnap, jobSnap, fencing, evSnaps);
          const job = jobSnap.data() as RecoveryJobMetadata;
          if (job.phase !== 'ORPHANING_EVENTS') {
            return;
          }
          if ((job.orphanEventsCursor?.eventId ?? null) !== (jobBefore.orphanEventsCursor?.eventId ?? null)) {
            return;
          }

          const writes: Array<() => void> = [];
          let lastCursor: DeterministicOrderCursor | null = job.orphanEventsCursor;
          let pageModified = 0;

          for (let i = 0; i < evSnaps.length; i++) {
            const evSnap = evSnaps[i]!;
            if (!evSnap.exists) continue;
            const evData = evSnap.data() as Record<string, unknown>;
            lastCursor = {
              blockNumber: Number(evData.blockNumber),
              transactionIndex: Number(evData.transactionIndex),
              logIndex: Number(evData.logIndex),
              eventId: evSnap.id
            };
            if (evData.canonical === true) {
              const evRef = eventRefs[i]!;
              writes.push(() =>
                tx.set(evRef, {
                  ...evData,
                  canonical: false
                })
              );
              pageModified++;
            }
          }

          const writeNow = Timestamp.fromMillis(nowMs());
          const nextPhase: RecoveryPhase = isFinalPage ? 'DISCOVERING_WORK' : 'ORPHANING_EVENTS';
          writes.push(() =>
            tx.set(jobRef, {
              ...job,
              orphanEventsCursor: lastCursor,
              phase: nextPhase,
              updatedAt: writeNow
            })
          );

          assertPreWriteLeaseUnexpired(leaseWindow);
          for (const applyWrite of writes) applyWrite();
          orphanedCount += pageModified;
          transitioned = isFinalPage;
        });
      } catch (err: unknown) {
        mapFencingError(err);
      }

      if (transitioned) {
        if (hooks?.afterPhaseTransition) {
          await hooks.afterPhaseTransition('DISCOVERING_WORK', leaseRef.current.jobId);
        }
        return orphanedCount;
      }
      pageIdx++;
    }
  }

  async function runDiscoveringWorkPhase(
    leaseRef: { current: RecoveryLeaseHandle }
  ): Promise<void> {
    const db = firestoreService.getFirestore();
    const cpRef = db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);
    const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(leaseRef.current.jobId);

    let pageIdx = 0;

    while (true) {
      leaseRef.current = await renewOrValidateLease(leaseRef.current);
      if (hooks?.beforeDiscoveryPage) {
        await hooks.beforeDiscoveryPage(pageIdx);
      }

      const jobSnapBefore = await jobRef.get();
      if (!jobSnapBefore.exists) {
        throw new RecoveryCorruptionError(`Missing recovery job ${leaseRef.current.jobId}`);
      }
      const jobBefore = jobSnapBefore.data() as RecoveryJobMetadata;
      if (jobBefore.phase !== 'DISCOVERING_WORK') {
        return;
      }

      let q: FirebaseFirestore.Query = db
        .collection(COLLECTION_MATERIALIZED_EVENT_RECEIPTS)
        .where('chainId', '==', chainId)
        .where('contractAddress', '==', contractAddress)
        .where('blockNumber', '>', jobBefore.commonAncestorBlock)
        .orderBy('blockNumber', 'asc')
        .orderBy('transactionIndex', 'asc')
        .orderBy('logIndex', 'asc')
        .orderBy(FieldPath.documentId(), 'asc');

      if (jobBefore.discoveryReceiptCursor) {
        q = q.startAfter(
          jobBefore.discoveryReceiptCursor.blockNumber,
          jobBefore.discoveryReceiptCursor.transactionIndex,
          jobBefore.discoveryReceiptCursor.logIndex,
          jobBefore.discoveryReceiptCursor.eventId
        );
      }

      const pageSnap = await q.limit(DISCOVERY_PAGE_SIZE).get();
      const isFinalPage = pageSnap.docs.length < DISCOVERY_PAGE_SIZE;

      // Deduplicate affected entities in this bounded <= 30-receipt page
      const candidateItems = new Map<
        string,
        {
          workItemId: string;
          kind: RecoveryWorkItem['kind'];
          targetCollection: string;
          targetDocId: string;
          targetPath: string;
        }
      >();

      let pageLastCursor: DeterministicOrderCursor | null = jobBefore.discoveryReceiptCursor;

      for (const rDoc of pageSnap.docs) {
        const rData = rDoc.data() as Record<string, unknown>;
        pageLastCursor = {
          blockNumber: Number(rData.blockNumber),
          transactionIndex: Number(rData.transactionIndex),
          logIndex: Number(rData.logIndex),
          eventId: rDoc.id
        };

        const affected = Array.isArray(rData.affectedDocumentIds)
          ? (rData.affectedDocumentIds as unknown[])
          : [];
        for (const rawPath of affected) {
          if (typeof rawPath !== 'string') continue;
          const { targetCollection, targetDocId } = parseEntityTargetPath(rawPath);
          const kind: RecoveryWorkItem['kind'] = REBUILD_ENTITY_COLLECTIONS.has(targetCollection)
            ? 'REBUILD_ENTITY'
            : 'DELETE_IMMUTABLE_ENTITY';
          const workItemId = computeWorkItemDocId(kind, rawPath);
          if (!candidateItems.has(workItemId)) {
            candidateItems.set(workItemId, {
              workItemId,
              kind,
              targetCollection,
              targetDocId,
              targetPath: rawPath
            });
          }
        }
      }

      const uniqueList = Array.from(candidateItems.values());
      const fencing: RecoveryFencingToken = {
        checkpointId,
        jobId: leaseRef.current.jobId,
        expectedVersion: leaseRef.current.checkpointVersion,
        leaseOwnerId: leaseRef.current.workerId,
        safetyMarginMs,
        nowMs
      };

      let transitioned = false;

      try {
        await db.runTransaction(async (tx) => {
          const wiRefs = uniqueList.map((item) =>
            jobRef.collection(SUBCOLLECTION_WORK_ITEMS).doc(item.workItemId)
          );
          const [cpSnap, jobSnap, ...wiSnaps] = await Promise.all([
            tx.get(cpRef),
            tx.get(jobRef),
            ...wiRefs.map((r) => tx.get(r))
          ]);

          const leaseWindow = evaluateRecoveryFencingInTx(cpSnap, jobSnap, fencing, wiSnaps);
          const job = jobSnap.data() as RecoveryJobMetadata;
          if (job.phase !== 'DISCOVERING_WORK') {
            return;
          }
          if (
            (job.discoveryReceiptCursor?.eventId ?? null) !==
            (jobBefore.discoveryReceiptCursor?.eventId ?? null)
          ) {
            return;
          }

          const writes: Array<() => void> = [];
          const writeNow = Timestamp.fromMillis(nowMs());
          let createdCount = 0;

          for (let i = 0; i < uniqueList.length; i++) {
            const wiSnap = wiSnaps[i]!;
            if (!wiSnap.exists) {
              const item = uniqueList[i]!;
              const wiDoc: RecoveryWorkItem = {
                workItemId: item.workItemId,
                kind: item.kind,
                targetCollection: item.targetCollection,
                targetDocId: item.targetDocId,
                targetPath: item.targetPath,
                status: 'PENDING',
                updatedAt: writeNow
              };
              const wiRef = wiRefs[i]!;
              writes.push(() => tx.create(wiRef, wiDoc));
              createdCount++;
            }
          }

          const nextPhase: RecoveryPhase = isFinalPage ? 'STAGING_ENTITIES' : 'DISCOVERING_WORK';
          writes.push(() =>
            tx.set(jobRef, {
              ...job,
              discoveryReceiptCursor: pageLastCursor,
              totalWorkItems: job.totalWorkItems + createdCount,
              phase: nextPhase,
              updatedAt: writeNow
            })
          );

          assertPreWriteLeaseUnexpired(leaseWindow);
          for (const applyWrite of writes) applyWrite();
          transitioned = isFinalPage;
        });
      } catch (err: unknown) {
        mapFencingError(err);
      }

      if (transitioned) {
        if (hooks?.afterPhaseTransition) {
          await hooks.afterPhaseTransition('STAGING_ENTITIES', leaseRef.current.jobId);
        }
        return;
      }
      pageIdx++;
    }
  }

  async function runStagingEntitiesPhase(
    leaseRef: { current: RecoveryLeaseHandle },
    commonAncestorBlock: number
  ): Promise<void> {
    const db = firestoreService.getFirestore();
    const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(leaseRef.current.jobId);
    const regCache = new Map<string, Awaited<ReturnType<typeof import('../materialization/index.js').preFetchAndValidateRegistration>>>();
    const defectMfrCache = new Map<string, string>();

    while (true) {
      leaseRef.current = await renewOrValidateLease(leaseRef.current);

      const pendingSnap = await jobRef
        .collection(SUBCOLLECTION_WORK_ITEMS)
        .where('kind', '==', 'REBUILD_ENTITY')
        .where('status', '==', 'PENDING')
        .limit(25)
        .get();

      if (pendingSnap.empty) {
        await transitionJobPhase(leaseRef.current, 'STAGING_ENTITIES', 'COMMITTING_ENTITIES');
        return;
      }

      for (const wiDoc of pendingSnap.docs) {
        const wi = wiDoc.data() as RecoveryWorkItem;
        if (hooks?.beforeStageEntity) {
          await hooks.beforeStageEntity(wi.targetPath);
        }

        leaseRef.current = await stageEntityRebuild({
          db,
          checkpointId,
          jobId: leaseRef.current.jobId,
          workItem: wi,
          commonAncestorBlock,
          chainId,
          contractAddress,
          rpcClient,
          safetyMarginMs,
          nowMs,
          ensureLeaseValid: async () => {
            leaseRef.current = await renewOrValidateLease(leaseRef.current);
            return leaseRef.current;
          },
          regCache,
          defectMfrCache
        });
      }
    }
  }

  async function runCommittingEntitiesPhase(
    leaseRef: { current: RecoveryLeaseHandle },
    commonAncestorBlock: number
  ): Promise<number> {
    const db = firestoreService.getFirestore();
    const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(leaseRef.current.jobId);

    let totalRebuilt = 0;
    let batchIdx = 0;

    // 1. Commit all STAGED REBUILD_ENTITY work items in bounded <= 60 entity batches
    while (true) {
      leaseRef.current = await renewOrValidateLease(leaseRef.current);
      const stagedSnap = await jobRef
        .collection(SUBCOLLECTION_WORK_ITEMS)
        .where('kind', '==', 'REBUILD_ENTITY')
        .where('status', '==', 'STAGED')
        .limit(MAX_ATOMIC_SWAP_ENTITIES)
        .get();

      if (stagedSnap.empty) {
        break;
      }

      const workItems = stagedSnap.docs.map((d) => d.data() as RecoveryWorkItem);
      if (hooks?.beforeCommitSwapBatch) {
        await hooks.beforeCommitSwapBatch(
          batchIdx,
          workItems.map((w) => w.targetPath)
        );
      }

      const res = await commitStagedEntitiesBatch({
        db,
        checkpointId,
        jobId: leaseRef.current.jobId,
        workItems,
        lease: leaseRef.current,
        safetyMarginMs,
        nowMs
      });

      totalRebuilt += res.committedCount + res.deletedCount;
      batchIdx++;
    }

    // 2. Delete orphaned immutable entities (defect_reports, transfer_authorizations) in bounded <= 60 batches
    while (true) {
      leaseRef.current = await renewOrValidateLease(leaseRef.current);
      const immSnap = await jobRef
        .collection(SUBCOLLECTION_WORK_ITEMS)
        .where('kind', '==', 'DELETE_IMMUTABLE_ENTITY')
        .where('status', '==', 'PENDING')
        .limit(MAX_ATOMIC_SWAP_ENTITIES)
        .get();

      if (immSnap.empty) {
        break;
      }

      const workItems = immSnap.docs.map((d) => d.data() as RecoveryWorkItem);
      if (hooks?.beforeCommitSwapBatch) {
        await hooks.beforeCommitSwapBatch(
          batchIdx,
          workItems.map((w) => w.targetPath)
        );
      }

      const deletedCount = await commitDeleteImmutableEntitiesBatch({
        db,
        checkpointId,
        jobId: leaseRef.current.jobId,
        chainId,
        contractAddress,
        commonAncestorBlock,
        workItems,
        lease: leaseRef.current,
        safetyMarginMs,
        nowMs
      });

      totalRebuilt += deletedCount;
      batchIdx++;
    }

    await transitionJobPhase(
      leaseRef.current,
      'COMMITTING_ENTITIES',
      'DELETING_ORPHAN_RECEIPTS'
    );
    return totalRebuilt;
  }

  async function runDeletingOrphanReceiptsPhase(
    leaseRef: { current: RecoveryLeaseHandle },
    commonAncestorBlock: number
  ): Promise<number> {
    const db = firestoreService.getFirestore();
    const cpRef = db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);
    const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(leaseRef.current.jobId);

    let deletedTotal = 0;
    let pageIdx = 0;

    while (true) {
      leaseRef.current = await renewOrValidateLease(leaseRef.current);
      if (hooks?.beforeDeleteReceiptsPage) {
        await hooks.beforeDeleteReceiptsPage(pageIdx);
      }

      const jobSnapBefore = await jobRef.get();
      if (!jobSnapBefore.exists) {
        throw new RecoveryCorruptionError(`Missing recovery job ${leaseRef.current.jobId}`);
      }
      const jobBefore = jobSnapBefore.data() as RecoveryJobMetadata;
      if (jobBefore.phase !== 'DELETING_ORPHAN_RECEIPTS') {
        return deletedTotal;
      }

      let q: FirebaseFirestore.Query = db
        .collection(COLLECTION_MATERIALIZED_EVENT_RECEIPTS)
        .where('chainId', '==', chainId)
        .where('contractAddress', '==', contractAddress)
        .where('blockNumber', '>', commonAncestorBlock)
        .orderBy('blockNumber', 'asc')
        .orderBy('transactionIndex', 'asc')
        .orderBy('logIndex', 'asc')
        .orderBy(FieldPath.documentId(), 'asc');

      if (jobBefore.orphanReceiptsDeleteCursor) {
        q = q.startAfter(
          jobBefore.orphanReceiptsDeleteCursor.blockNumber,
          jobBefore.orphanReceiptsDeleteCursor.transactionIndex,
          jobBefore.orphanReceiptsDeleteCursor.logIndex,
          jobBefore.orphanReceiptsDeleteCursor.eventId
        );
      }

      const snap = await q.limit(DELETE_RECEIPT_PAGE_SIZE).get();
      const isFinalPage = snap.docs.length < DELETE_RECEIPT_PAGE_SIZE;

      if (isFinalPage) {
        // Delete orphaned indexed_blocks history above A before entering PROMOTING_CANONICAL
        while (true) {
          leaseRef.current = await renewOrValidateLease(leaseRef.current);
          const deletedBlocks = await firestoreService.deleteIndexedBlocksAbove(
            chainId,
            contractAddress,
            commonAncestorBlock,
            {
              checkpointId,
              jobId: leaseRef.current.jobId,
              expectedVersion: leaseRef.current.checkpointVersion,
              leaseOwnerId: leaseRef.current.workerId,
              safetyMarginMs,
              nowMs
            }
          );
          if (deletedBlocks === 0) break;
        }
      }

      const fencing: RecoveryFencingToken = {
        checkpointId,
        jobId: leaseRef.current.jobId,
        expectedVersion: leaseRef.current.checkpointVersion,
        leaseOwnerId: leaseRef.current.workerId,
        safetyMarginMs,
        nowMs
      };

      let transitioned = false;

      try {
        await db.runTransaction(async (tx) => {
          const [cpSnap, jobSnap] = await Promise.all([tx.get(cpRef), tx.get(jobRef)]);
          const leaseWindow = evaluateRecoveryFencingInTx(cpSnap, jobSnap, fencing);
          const job = jobSnap.data() as RecoveryJobMetadata;
          if (job.phase !== 'DELETING_ORPHAN_RECEIPTS') {
            return;
          }
          if (
            (job.orphanReceiptsDeleteCursor?.eventId ?? null) !==
            (jobBefore.orphanReceiptsDeleteCursor?.eventId ?? null)
          ) {
            return;
          }

          let lastCursor: DeterministicOrderCursor | null = job.orphanReceiptsDeleteCursor;
          for (const d of snap.docs) {
            const data = d.data() as Record<string, unknown>;
            lastCursor = {
              blockNumber: Number(data.blockNumber),
              transactionIndex: Number(data.transactionIndex),
              logIndex: Number(data.logIndex),
              eventId: d.id
            };
          }

          assertPreWriteLeaseUnexpired(leaseWindow);
          for (const d of snap.docs) {
            tx.delete(db.collection(COLLECTION_MATERIALIZED_EVENT_RECEIPTS).doc(d.id));
          }

          const nextPhase: RecoveryPhase = isFinalPage
            ? 'PROMOTING_CANONICAL'
            : 'DELETING_ORPHAN_RECEIPTS';
          tx.set(jobRef, {
            ...job,
            orphanReceiptsDeleteCursor: lastCursor,
            phase: nextPhase,
            updatedAt: Timestamp.fromMillis(nowMs())
          });

          deletedTotal += snap.docs.length;
          transitioned = isFinalPage;
        });
      } catch (err: unknown) {
        mapFencingError(err);
      }

      if (transitioned) {
        if (hooks?.afterPhaseTransition) {
          await hooks.afterPhaseTransition('PROMOTING_CANONICAL', leaseRef.current.jobId);
        }
        return deletedTotal;
      }
      pageIdx++;
    }
  }

  async function runPromotingCanonicalPhase(
    leaseRef: { current: RecoveryLeaseHandle },
    jobSnapshot: RecoveryJobMetadata
  ): Promise<number> {
    const db = firestoreService.getFirestore();
    const cpRef = db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);
    const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(leaseRef.current.jobId);

    // Build canonical replacement candidate list for [scanFrom .. safeHead] starting from persisted A
    const plan = await scanReplacementCandidates({
      config,
      rpcClient,
      commonAncestorBlock: jobSnapshot.commonAncestorBlock,
      commonAncestorHash: jobSnapshot.commonAncestorHash,
      coldStartPreRange: jobSnapshot.restoreColdStart,
      preservedColdStartBlock: jobSnapshot.restoreColdStartBlock,
      headerConcurrency
    });

    const candidates: RecoveryPromoteCandidate[] = plan.promotionCandidates.map((c) => ({
      decoded: c.decoded,
      rawTopics: c.rawTopics,
      rawData: c.rawData,
      verifiedBlockHash: c.verifiedBlockHash,
      blockTimestampSeconds: c.blockTimestampSeconds
    }));

    let promotedTotal = 0;
    let pageIdx = 0;

    while (true) {
      leaseRef.current = await renewOrValidateLease(leaseRef.current);
      if (hooks?.beforePromotePage) {
        await hooks.beforePromotePage(pageIdx);
      }

      const jobSnapBefore = await jobRef.get();
      if (!jobSnapBefore.exists) {
        throw new RecoveryCorruptionError(`Missing recovery job ${leaseRef.current.jobId}`);
      }
      const jobBefore = jobSnapBefore.data() as RecoveryJobMetadata;
      if (jobBefore.phase !== 'PROMOTING_CANONICAL') {
        return promotedTotal;
      }

      const cursor = jobBefore.promoteCursor;
      const remaining = cursor
        ? candidates.filter((c) => {
            const cCursor: DeterministicOrderCursor = {
              blockNumber: c.decoded.blockNumber,
              transactionIndex: c.decoded.transactionIndex,
              logIndex: c.decoded.logIndex,
              eventId: c.decoded.eventId
            };
            return compareCursors(cCursor, cursor) > 0;
          })
        : candidates;

      const slice = remaining.slice(0, PROMOTE_PAGE_SIZE);
      const isFinalPage = remaining.length <= PROMOTE_PAGE_SIZE;

      let slicePromoted = 0;
      if (slice.length > 0) {
        const fencing: RecoveryFencingToken = {
          checkpointId,
          jobId: leaseRef.current.jobId,
          expectedVersion: leaseRef.current.checkpointVersion,
          leaseOwnerId: leaseRef.current.workerId,
          safetyMarginMs,
          nowMs
        };
        try {
          const res = await firestoreService.promoteEventsForRecovery(slice, fencing);
          slicePromoted = res.promotedCount;
        } catch (err: unknown) {
          mapFencingError(err);
        }
      }

      const lastItem = slice.length > 0 ? slice[slice.length - 1]! : null;
      const nextCursor: DeterministicOrderCursor | null = lastItem
        ? {
            blockNumber: lastItem.decoded.blockNumber,
            transactionIndex: lastItem.decoded.transactionIndex,
            logIndex: lastItem.decoded.logIndex,
            eventId: lastItem.decoded.eventId
          }
        : cursor;

      const fencing: RecoveryFencingToken = {
        checkpointId,
        jobId: leaseRef.current.jobId,
        expectedVersion: leaseRef.current.checkpointVersion,
        leaseOwnerId: leaseRef.current.workerId,
        safetyMarginMs,
        nowMs
      };

      let transitioned = false;

      try {
        await db.runTransaction(async (tx) => {
          const [cpSnap, jobSnap] = await Promise.all([tx.get(cpRef), tx.get(jobRef)]);
          const leaseWindow = evaluateRecoveryFencingInTx(cpSnap, jobSnap, fencing);
          const job = jobSnap.data() as RecoveryJobMetadata;
          if (job.phase !== 'PROMOTING_CANONICAL') {
            return;
          }
          if ((job.promoteCursor?.eventId ?? null) !== (cursor?.eventId ?? null)) {
            return;
          }

          assertPreWriteLeaseUnexpired(leaseWindow);
          const nextPhase: RecoveryPhase = isFinalPage ? 'COMPLETING' : 'PROMOTING_CANONICAL';
          tx.set(jobRef, {
            ...job,
            promoteCursor: nextCursor,
            phase: nextPhase,
            updatedAt: Timestamp.fromMillis(nowMs())
          });
          transitioned = isFinalPage;
        });
      } catch (err: unknown) {
        mapFencingError(err);
      }

      promotedTotal += slicePromoted;
      if (transitioned) {
        if (hooks?.afterPhaseTransition) {
          await hooks.afterPhaseTransition('COMPLETING', leaseRef.current.jobId);
        }
        return promotedTotal;
      }
      pageIdx++;
    }
  }

  async function runCompletingPhase(
    leaseRef: { current: RecoveryLeaseHandle }
  ): Promise<{ checkpoint: IndexerCheckpoint; job: RecoveryJobMetadata }> {
    const db = firestoreService.getFirestore();
    const cpRef = db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId);
    const jobRef = db.collection(COLLECTION_RECOVERY_JOBS).doc(leaseRef.current.jobId);

    if (hooks?.beforeCompletingCommit) {
      await hooks.beforeCompletingCommit(leaseRef.current.jobId);
    }

    leaseRef.current = await renewOrValidateLease(leaseRef.current);

    // Fetch current safeHead and confirm commonAncestorBlock still matches canonical hash before finishing
    const jobBeforeSnap = await jobRef.get();
    if (!jobBeforeSnap.exists) {
      throw new RecoveryCorruptionError(`Missing recovery job ${leaseRef.current.jobId}`);
    }
    const jobBefore = jobBeforeSnap.data() as RecoveryJobMetadata;

    const canonicalAnchor = await fetchAndVerifyBlock(rpcClient, jobBefore.commonAncestorBlock);
    if (jobBefore.commonAncestorBlock === 0 && canonicalAnchor.parentHash !== ZERO_HASH_32) {
      throw new RecoveryChainInconsistencyError('Genesis block 0 has unexpected parentHash.');
    }
    if (canonicalAnchor.hash !== jobBefore.commonAncestorHash.toLowerCase()) {
      throw new DeepReorgError(
        `Common ancestor block ${jobBefore.commonAncestorBlock} reorganized during COMPLETING (${jobBefore.commonAncestorHash} vs ${canonicalAnchor.hash}).`
      );
    }

    const fencing: RecoveryFencingToken = {
      checkpointId,
      jobId: leaseRef.current.jobId,
      expectedVersion: leaseRef.current.checkpointVersion,
      leaseOwnerId: leaseRef.current.workerId,
      safetyMarginMs,
      nowMs
    };

    try {
      return await db.runTransaction(async (tx) => {
        const [cpSnap, jobSnap] = await Promise.all([tx.get(cpRef), tx.get(jobRef)]);
        const leaseWindow = evaluateRecoveryFencingInTx(cpSnap, jobSnap, fencing);
        const cp = cpSnap.data() as IndexerCheckpoint;
        const job = jobSnap.data() as RecoveryJobMetadata;

        if (job.phase !== 'COMPLETING') {
          throw new RecoveryCorruptionError(
            `Expected recovery job phase COMPLETING, found "${job.phase}".`
          );
        }

        const nowTs = Timestamp.fromMillis(nowMs());
        const normalizedStart =
          typeof startBlock === 'number' && Number.isSafeInteger(startBlock) && startBlock >= 0
            ? startBlock
            : 0;

        const coldStartTarget = job.restoreColdStart
          ? job.restoreColdStartBlock ?? normalizedStart
          : null;

        const restoredLastIndexedBlock = job.restoreColdStart
          ? coldStartTarget! > 0
            ? coldStartTarget! - 1
            : 0
          : job.commonAncestorBlock;

        const nextCp: IndexerCheckpoint = {
          ...cp,
          lastIndexedBlock: restoredLastIndexedBlock,
          lastIndexedBlockHash: job.commonAncestorHash.toLowerCase(),
          lastFinalizedBlock: Math.max(cp.lastFinalizedBlock, job.targetSafeHead),
          checkpointTimestamp: validateAndConvertTimestamp(job.commonAncestorTimestampSec),
          hasIndexedBlocks: !job.restoreColdStart,
          coldStartBlock: coldStartTarget,
          status: 'SYNCED',
          activeRecoveryJobId: null,
          consecutiveRpcErrors: 0,
          leaseOwnerId: null,
          leaseExpiresAt: null,
          version: cp.version + 1,
          updatedAt: nowTs
        };

        const nextJob: RecoveryJobMetadata = {
          ...job,
          phase: 'COMPLETED',
          leaseOwnerId: null,
          leaseExpiresAt: null,
          updatedAt: nowTs
        };

        assertPreWriteLeaseUnexpired(leaseWindow);
        tx.set(jobRef, nextJob);
        tx.set(cpRef, nextCp);
        return { checkpoint: nextCp, job: nextJob };
      });
    } catch (err: unknown) {
      mapFencingError(err);
    }
  }

  async function executeRecovery(reason?: string): Promise<RecoveryResult> {
    if (activeInMemory) {
      throw new RecoveryError('Recovery execution already running in this manager instance.');
    }
    activeInMemory = true;

    let leaseRef: { current: RecoveryLeaseHandle } | null = null;
    let orphanedEventsCount = 0;
    let rebuiltEntitiesCount = 0;
    let deletedOrphanReceiptsCount = 0;
    let promotedEventsCount = 0;

    try {
      const { lease, job: initialJob } = await acquireOrCreateRecoveryJob(reason);
      leaseRef = { current: lease };

      let currentJob = initialJob;

      // Resume / execute from durable phase sequentially
      while (true) {
        leaseRef.current = await renewOrValidateLease(leaseRef.current);
        const db = firestoreService.getFirestore();
        const [latestCpSnap, latestJobSnap] = await Promise.all([
          db.collection(COLLECTION_INDEXER_CHECKPOINTS).doc(checkpointId).get(),
          db.collection(COLLECTION_RECOVERY_JOBS).doc(leaseRef.current.jobId).get()
        ]);
        if (!latestCpSnap.exists) {
          throw new RecoveryLeaseLostError('Checkpoint vanished during active recovery.');
        }
        const latestCp = latestCpSnap.data() as IndexerCheckpoint;
        if (
          latestCp.version !== leaseRef.current.checkpointVersion ||
          latestCp.leaseOwnerId !== leaseRef.current.workerId ||
          latestCp.activeRecoveryJobId !== leaseRef.current.jobId
        ) {
          throw new RecoveryLeaseLostError(
            `Recovery lease superseded before entering next phase (expected version=${leaseRef.current.checkpointVersion}, actual version=${latestCp.version}, owner=${latestCp.leaseOwnerId ?? 'null'}).`
          );
        }
        if (!latestJobSnap.exists) {
          throw new RecoveryCorruptionError(`Recovery job ${leaseRef.current.jobId} missing.`);
        }
        currentJob = latestJobSnap.data() as RecoveryJobMetadata;

        switch (currentJob.phase) {
          case 'ORPHANING_EVENTS':
            orphanedEventsCount += await runOrphaningEventsPhase(leaseRef);
            break;
          case 'DISCOVERING_WORK':
            await runDiscoveringWorkPhase(leaseRef);
            break;
          case 'STAGING_ENTITIES':
            await runStagingEntitiesPhase(leaseRef, currentJob.commonAncestorBlock);
            break;
          case 'COMMITTING_ENTITIES':
            rebuiltEntitiesCount += await runCommittingEntitiesPhase(
              leaseRef,
              currentJob.commonAncestorBlock
            );
            break;
          case 'DELETING_ORPHAN_RECEIPTS':
            deletedOrphanReceiptsCount += await runDeletingOrphanReceiptsPhase(
              leaseRef,
              currentJob.commonAncestorBlock
            );
            break;
          case 'PROMOTING_CANONICAL':
            promotedEventsCount += await runPromotingCanonicalPhase(leaseRef, currentJob);
            break;
          case 'COMPLETING': {
            const { checkpoint, job } = await runCompletingPhase(leaseRef);
            logInfo('Reorg recovery completed cleanly', {
              jobId: job.jobId,
              commonAncestorBlock: job.commonAncestorBlock,
              restoredLastIndexedBlock: checkpoint.lastIndexedBlock,
              orphanedEventsCount,
              rebuiltEntitiesCount: Math.max(rebuiltEntitiesCount, job.completedWorkItems),
              deletedOrphanReceiptsCount,
              promotedEventsCount
            });
            return {
              status: 'RECOVERED',
              jobId: job.jobId,
              commonAncestorBlock: job.commonAncestorBlock,
              safeHeadBlock: job.targetSafeHead,
              orphanedEventsCount,
              rebuiltEntitiesCount: Math.max(rebuiltEntitiesCount, job.completedWorkItems),
              deletedOrphanReceiptsCount,
              promotedEventsCount,
              checkpoint
            };
          }
          case 'HALTED':
            throw new IndexerHaltedError(`Recovery job ${currentJob.jobId} is HALTED.`);
          case 'COMPLETED':
            throw new RecoveryCorruptionError(
              `Recovery job ${currentJob.jobId} reached COMPLETED unexpectedly.`
            );
          default:
            throw new RecoveryCorruptionError(`Unknown recovery phase "${currentJob.phase}".`);
        }
      }
    } catch (err: unknown) {
      if (
        err instanceof DeepReorgError ||
        err instanceof RecoveryCorruptionError ||
        err instanceof ConflictingEventError
      ) {
        logError('Fatal recovery error; halting checkpoint for manual intervention', {
          error: err.message
        });
        await haltCheckpointOnFatalRecoveryError(leaseRef?.current ?? null, err);
      } else if (!(err instanceof StaleRecoveryLeaseError) && !(err instanceof RecoveryLeaseLostError)) {
        logWarn('Recovery interrupted with recoverable error', {
          error: err instanceof Error ? err.message : String(err)
        });
      }
      throw err;
    } finally {
      activeInMemory = false;
    }
  }

  async function recoverIfNeeded(): Promise<RecoveryResult> {
    const cp = await firestoreService.getCheckpoint(chainId, contractAddress);
    if (!cp) {
      return {
        status: 'NO_RECOVERY_NEEDED',
        orphanedEventsCount: 0,
        rebuiltEntitiesCount: 0,
        deletedOrphanReceiptsCount: 0,
        promotedEventsCount: 0,
        checkpoint: null
      };
    }
    if (cp.status === 'HALTED') {
      throw new IndexerHaltedError('Checkpoint is HALTED; cannot proceed without intervention.');
    }
    if (cp.status !== 'RECOVERING') {
      return {
        status: 'NO_RECOVERY_NEEDED',
        orphanedEventsCount: 0,
        rebuiltEntitiesCount: 0,
        deletedOrphanReceiptsCount: 0,
        promotedEventsCount: 0,
        checkpoint: cp
      };
    }

    return executeRecovery('Resuming RECOVERING checkpoint');
  }

  return {
    get reorgRecoveryInProgress(): boolean {
      return activeInMemory;
    },
    recoverIfNeeded,
    executeRecovery
  };
}
