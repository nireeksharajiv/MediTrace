import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Timestamp } from 'firebase-admin/firestore';
import {
  createFirestoreService,
  validateAndConvertTimestamp,
  computeCheckpointId,
  mapDecodedEventToFirestoreEvent,
  deepEqualCanonical,
  areImmutableEventPayloadsEqual,
  isAlreadyExistsError,
  MAX_BATCH_SIZE,
  MAX_SAFE_EPOCH_SECONDS,
  COLLECTION_BLOCKCHAIN_EVENTS,
  COLLECTION_INDEXER_CHECKPOINTS,
  FirestoreError,
  FirestoreAuthError,
  ConflictingEventError,
  PartialBatchWriteError,
  CheckpointVersionConflictError,
  CheckpointNotFoundError,
  InvalidTimestampError,
  InvalidMetadataError,
  LeaseFencingError,
  type FirestoreBlockchainEvent,
  type IndexerCheckpoint,
  type LeaseFencingToken
} from '../src/firestore/index.js';
import { MEDITRACE_EVENT_NAMES, type MediTraceEventName } from '../src/contracts/index.js';
import { computeEventId, type DecodedEvent } from '../src/events/index.js';

// =========================================
// HERMETIC IN-MEMORY FIRESTORE MOCK
// =========================================

interface MockDoc {
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

function createMockFirestore() {
  const collections = new Map<string, Map<string, Record<string, unknown>>>();

  function getColMap(name: string): Map<string, Record<string, unknown>> {
    let col = collections.get(name);
    if (!col) {
      col = new Map<string, Record<string, unknown>>();
      collections.set(name, col);
    }
    return col;
  }

  let failNextBatch = false;
  let failBatchOnIndex: number | null = null;
  let batchCommitCount = 0;
  let docWriteCount = 0;
  const batchCommitSizes: number[] = [];
  let onBeforeBatchCommit: (() => void | Promise<void>) | null = null;
  const onBeforeBatchCommitQueue: Array<() => void | Promise<void>> = [];

  const mockDb = {
    _collections: collections,
    _setFailNextBatch(val: boolean) {
      failNextBatch = val;
    },
    _setFailBatchOnIndex(idx: number | null) {
      failBatchOnIndex = idx;
    },
    _setOnBeforeBatchCommit(hook: (() => void | Promise<void>) | null) {
      onBeforeBatchCommit = hook;
    },
    _addOnBeforeBatchCommit(hook: () => void | Promise<void>) {
      onBeforeBatchCommitQueue.push(hook);
    },
    _getBatchCommitCount() {
      return batchCommitCount;
    },
    _getDocWriteCount() {
      return docWriteCount;
    },
    _getBatchCommitSizes() {
      return [...batchCommitSizes];
    },
    _resetStats() {
      batchCommitCount = 0;
      docWriteCount = 0;
      batchCommitSizes.length = 0;
      failNextBatch = false;
      failBatchOnIndex = null;
      onBeforeBatchCommit = null;
      onBeforeBatchCommitQueue.length = 0;
    },

    collection(colName: string) {
      return {
        doc(docId: string) {
          return {
            id: docId,
            colName,
            async get(): Promise<MockDoc> {
              const col = getColMap(colName);
              const data = col.get(docId);
              return {
                exists: data !== undefined,
                data: () => (data ? { ...data } : undefined)
              };
            },
            async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
              docWriteCount++;
              const col = getColMap(colName);
              if (opts?.merge && col.has(docId)) {
                col.set(docId, { ...col.get(docId)!, ...data });
              } else {
                col.set(docId, { ...data });
              }
            }
          };
        }
      };
    },

    async getAll(...docRefs: Array<{ id: string; colName: string }>): Promise<MockDoc[]> {
      return docRefs.map((ref) => {
        const col = getColMap(ref.colName);
        const data = col.get(ref.id);
        return {
          exists: data !== undefined,
          data: () => (data ? { ...data } : undefined)
        };
      });
    },

    batch() {
      const writes: Array<(getStagedCol: (name: string) => Map<string, Record<string, unknown>>) => void> = [];

      return {
        set(
          docRef: { id: string; colName: string },
          data: Record<string, unknown>,
          opts?: { merge?: boolean }
        ) {
          writes.push((getStagedCol) => {
            const col = getStagedCol(docRef.colName);
            if (opts?.merge && col.has(docRef.id)) {
              col.set(docRef.id, { ...col.get(docRef.id)!, ...data });
            } else {
              col.set(docRef.id, { ...data });
            }
          });
        },
        create(docRef: { id: string; colName: string }, data: Record<string, unknown>) {
          writes.push((getStagedCol) => {
            const col = getStagedCol(docRef.colName);
            if (col.has(docRef.id)) {
              const err = new Error(`Document already exists: ${docRef.id}`) as Error & {
                code: number;
              };
              err.code = 6; // ALREADY_EXISTS
              throw err;
            }
            col.set(docRef.id, { ...data });
          });
        },
        async commit(): Promise<void> {
          if (onBeforeBatchCommit) {
            const hook = onBeforeBatchCommit;
            onBeforeBatchCommit = null;
            await hook();
          } else if (onBeforeBatchCommitQueue.length > 0) {
            const hook = onBeforeBatchCommitQueue.shift()!;
            await hook();
          }

          if (
            failNextBatch ||
            (failBatchOnIndex !== null && batchCommitCount === failBatchOnIndex)
          ) {
            failNextBatch = false;
            const err = new Error('Simulated transient Firestore batch write failure') as Error & {
              code: number;
            };
            err.code = 14; // UNAVAILABLE
            throw err;
          }

          // 1. Create a staged copy of all collections to guarantee all-or-nothing atomicity
          const stagedCollections = new Map<string, Map<string, Record<string, unknown>>>();
          for (const [colName, colMap] of collections.entries()) {
            stagedCollections.set(colName, new Map(colMap));
          }

          function getStagedCol(name: string): Map<string, Record<string, unknown>> {
            let col = stagedCollections.get(name);
            if (!col) {
              col = new Map<string, Record<string, unknown>>();
              stagedCollections.set(name, col);
            }
            return col;
          }

          // 2. Execute all writes against the staged state (if any throws, stagedCollections is discarded)
          for (const write of writes) {
            write(getStagedCol);
          }

          // 3. If all writes succeeded without throwing, atomically commit staged state to live database
          for (const [colName, colMap] of stagedCollections.entries()) {
            const liveCol = getColMap(colName);
            liveCol.clear();
            for (const [k, v] of colMap.entries()) {
              liveCol.set(k, v);
            }
          }

          docWriteCount += writes.length;
          batchCommitCount++;
          batchCommitSizes.push(writes.length);
        }
      };
    },

    async runTransaction<T>(
      updateFunction: (transaction: {
        get(docRef: { id: string; colName: string }): Promise<MockDoc>;
        set(docRef: { id: string; colName: string }, data: Record<string, unknown>): void;
      }) => Promise<T>
    ): Promise<T> {
      const stagedWrites: Array<() => void> = [];

      const tx = {
        async get(docRef: { id: string; colName: string }): Promise<MockDoc> {
          const col = getColMap(docRef.colName);
          const data = col.get(docRef.id);
          return {
            exists: data !== undefined,
            data: () => (data ? { ...data } : undefined)
          };
        },
        set(docRef: { id: string; colName: string }, data: Record<string, unknown>) {
          stagedWrites.push(() => {
            const col = getColMap(docRef.colName);
            col.set(docRef.id, { ...data });
          });
        }
      };

      const result = await updateFunction(tx);
      for (const write of stagedWrites) {
        write();
      }
      return result;
    }
  };

  return mockDb as unknown as FirebaseFirestore.Firestore & {
    _collections: typeof collections;
    _setFailNextBatch(val: boolean): void;
    _getBatchCommitCount(): number;
    _getBatchCommitSizes(): number[];
  };
}

// Helper to synthesize a valid DecodedEvent for testing
function createSampleDecodedEvent(eventName: MediTraceEventName, index = 0): DecodedEvent {
  const chainId = 31337;
  const contractAddress = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const blockHash = '0x' + '11'.repeat(32);
  const txHash = '0x' + index.toString(16).padStart(64, '0');
  const logIndex = index;
  const eventId = computeEventId(chainId, contractAddress, blockHash, txHash, logIndex);

  return {
    eventId,
    eventName,
    signature: `${eventName}(...)`,
    topic0: '0x' + 'ab'.repeat(32),
    chainId,
    contractAddress: contractAddress.toLowerCase(),
    blockHash,
    blockNumber: 100,
    transactionHash: txHash,
    transactionIndex: 0,
    logIndex,
    args: { sampleKey: `val_${index}` } as any,
    indexedParams: {},
    nonIndexedParams: { sampleKey: `val_${index}` },
    entityKeys: [`entity:${index}`]
  };
}

describe('MediTrace Phase 3C — Step 4: Firestore Integration & Canonical Event Store', () => {
  const dummyAddress = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const dummyChainId = 31337;
  let mockDb: ReturnType<typeof createMockFirestore>;

  beforeEach(() => {
    mockDb = createMockFirestore();
  });

  // =========================================
  // 1. TIMESTAMP SAFETY & VALIDATION
  // =========================================
  describe('1. Timestamp Validation & Precision Safety', () => {
    it('accepts valid safe integer numbers within range', () => {
      const ts = validateAndConvertTimestamp(1700000000);
      assert.ok(ts instanceof Timestamp);
      assert.equal(ts.seconds, 1700000000);
      assert.equal(ts.nanoseconds, 0);
    });

    it('accepts valid bigint within range', () => {
      const ts = validateAndConvertTimestamp(1700000000n);
      assert.ok(ts instanceof Timestamp);
      assert.equal(ts.seconds, 1700000000);
    });

    it('accepts valid numeric string within range', () => {
      const ts = validateAndConvertTimestamp('1700000000');
      assert.ok(ts instanceof Timestamp);
      assert.equal(ts.seconds, 1700000000);
    });

    it('rejects negative numbers and bigints', () => {
      assert.throws(() => validateAndConvertTimestamp(-1), InvalidTimestampError);
      assert.throws(() => validateAndConvertTimestamp(-100n), InvalidTimestampError);
    });

    it('rejects floating point epoch seconds to prevent silent precision loss', () => {
      assert.throws(() => validateAndConvertTimestamp(1700000000.5), InvalidTimestampError);
    });

    it('rejects non-numeric string values', () => {
      assert.throws(() => validateAndConvertTimestamp('abc'), InvalidTimestampError);
      assert.throws(() => validateAndConvertTimestamp('1700abc'), InvalidTimestampError);
      assert.throws(() => validateAndConvertTimestamp(''), InvalidTimestampError);
    });

    it('rejects values beyond MAX_SAFE_EPOCH_SECONDS', () => {
      assert.throws(() => validateAndConvertTimestamp(MAX_SAFE_EPOCH_SECONDS + 1), InvalidTimestampError);
      assert.throws(() => validateAndConvertTimestamp(BigInt(MAX_SAFE_EPOCH_SECONDS + 100)), InvalidTimestampError);
    });

    it('rejects null, undefined, or unexpected types', () => {
      assert.throws(() => validateAndConvertTimestamp(null as unknown as number), InvalidTimestampError);
      assert.throws(() => validateAndConvertTimestamp(undefined as unknown as number), InvalidTimestampError);
      assert.throws(() => validateAndConvertTimestamp({} as unknown as number), InvalidTimestampError);
    });
  });

  // =========================================
  // 2. ALL 19 EVENTS SCHEMA MAPPING
  // =========================================
  describe('2. All 19 Events Mapping & Deterministic Schema', () => {
    it('supports all 19 MediTrace domain events without loss or schema distortion', () => {
      const blockTimestamp = Timestamp.fromMillis(1700000000000);
      const indexedAt = Timestamp.now();

      for (let i = 0; i < MEDITRACE_EVENT_NAMES.length; i++) {
        const eventName = MEDITRACE_EVENT_NAMES[i]!;
        const decoded = createSampleDecodedEvent(eventName, i);
        const mapped = mapDecodedEventToFirestoreEvent(decoded, blockTimestamp, indexedAt);

        assert.equal(mapped.eventId, decoded.eventId);
        assert.equal(mapped.eventName, eventName);
        assert.equal(mapped.chainId, decoded.chainId);
        assert.equal(mapped.contractAddress, dummyAddress.toLowerCase());
        assert.equal(mapped.blockHash, decoded.blockHash.toLowerCase());
        assert.equal(mapped.transactionHash, decoded.transactionHash.toLowerCase());
        assert.equal(mapped.blockNumber, 100);
        assert.equal(mapped.transactionIndex, 0);
        assert.equal(mapped.logIndex, i);
        assert.equal(mapped.canonical, true);
        assert.equal(mapped.timestamp, blockTimestamp);
        assert.equal(mapped.indexedAt, indexedAt);
        assert.deepEqual(mapped.entityKeys, [`entity:${i}`]);
      }
    });

    it('rejects event mapping if eventId is corrupted or does not match canonical computation', () => {
      const blockTimestamp = Timestamp.fromMillis(1700000000000);
      const indexedAt = Timestamp.now();
      const decoded = createSampleDecodedEvent('MedicineRegistered', 1);

      // Mutate eventId to mismatch
      decoded.eventId = 'corrupted_event_id';

      assert.throws(
        () => mapDecodedEventToFirestoreEvent(decoded, blockTimestamp, indexedAt),
        InvalidMetadataError
      );
    });
  });

  // =========================================
  // 3. SAFE BATCH WRITING & CHUNKING
  // =========================================
  describe('3. Safe Batch Writing & 250-Operation Chunking', () => {
    it('handles empty events array safely as a no-op', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const result = await service.saveEvents([], 1700000000);

      assert.equal(result.totalEvents, 0);
      assert.equal(result.committedBatches, 0);
      assert.equal(result.eventIds.length, 0);
    });

    it('writes small batch within a single commit', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const events = [
        createSampleDecodedEvent('MedicineRegistered', 0),
        createSampleDecodedEvent('MedicineDispatched', 1),
        createSampleDecodedEvent('MedicineReceived', 2)
      ];

      const result = await service.saveEvents(events, 1700000000);

      assert.equal(result.totalEvents, 3);
      assert.equal(result.committedBatches, 1);
      assert.equal(mockDb._getBatchCommitCount(), 1);
      assert.deepEqual(mockDb._getBatchCommitSizes(), [3]);

      // Verify documents in mock Firestore
      const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS);
      assert.ok(col);
      assert.equal(col.size, 3);
      for (const ev of events) {
        assert.ok(col.has(ev.eventId));
        assert.equal(col.get(ev.eventId)!.canonical, true);
      }
    });

    it('automatically chunks 600 events into 3 separate batches of <= 250 operations', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const totalEvents = 600;
      const events: DecodedEvent[] = [];

      for (let i = 0; i < totalEvents; i++) {
        events.push(createSampleDecodedEvent('MedicineRegistered', i));
      }

      const result = await service.saveEvents(events, 1700000000);

      assert.equal(result.totalEvents, 600);
      assert.equal(result.committedBatches, 3);
      assert.equal(mockDb._getBatchCommitCount(), 3);
      assert.deepEqual(mockDb._getBatchCommitSizes(), [250, 250, 100]);

      // Verify all batches respected MAX_BATCH_SIZE
      for (const size of mockDb._getBatchCommitSizes()) {
        assert.ok(size <= MAX_BATCH_SIZE, `Batch size ${size} exceeded MAX_BATCH_SIZE ${MAX_BATCH_SIZE}`);
      }

      const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS);
      assert.equal(col!.size, 600);
    });

    it('fails safely when batch commit fails and never reports false success', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const events = [createSampleDecodedEvent('MedicineRegistered', 1)];

      mockDb._setFailNextBatch(true);

      await assert.rejects(
        () => service.saveEvents(events, 1700000000),
        (err: unknown) => {
          assert.ok(err instanceof FirestoreError);
          assert.ok((err as FirestoreError).message.includes('Failed to commit batch'));
          return true;
        }
      );
    });
  });

  // =========================================
  // 4. IDEMPOTENT WRITES, COMPLETE PAYLOAD EQUALITY & CONCURRENCY
  // =========================================
  describe('4. Idempotency, Complete Immutable Payload Equality & Concurrency', () => {
    it('is completely idempotent when identical events are rewritten and executes zero additional batch commits or document writes', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const events = [createSampleDecodedEvent('MedicineRegistered', 1)];

      // First write: commits 1 batch and writes 1 document
      const res1 = await service.saveEvents(events, 1700000000);
      assert.equal(res1.committedBatches, 1);
      assert.equal(res1.totalEvents, 1);
      assert.equal(mockDb._getBatchCommitCount(), 1);
      assert.equal(mockDb._getDocWriteCount(), 1);

      // Reset mock write counters
      mockDb._resetStats();

      // Second write with identical event: should detect identical event on pre-read and skip writing entirely
      const res2 = await service.saveEvents(events, 1700000000);
      assert.equal(res2.committedBatches, 0); // 0 batch commits executed
      assert.equal(res2.totalEvents, 1);
      assert.deepEqual(res2.eventIds, [events[0]!.eventId]);
      assert.equal(mockDb._getBatchCommitCount(), 0); // zero batches committed
      assert.equal(mockDb._getDocWriteCount(), 0); // zero document writes executed

      const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS);
      assert.equal(col!.size, 1);
    });

    it('throws ConflictingEventError if incoming event has conflicting eventName', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const eventA = createSampleDecodedEvent('MedicineRegistered', 1);

      await service.saveEvents([eventA], 1700000000);

      const conflictingEvent: DecodedEvent = {
        ...eventA,
        eventName: 'MedicineRecalled'
      };

      await assert.rejects(
        () => service.saveEvents([conflictingEvent], 1700000000),
        (err: unknown) => {
          assert.ok(err instanceof ConflictingEventError);
          assert.equal((err as ConflictingEventError).eventId, eventA.eventId);
          assert.ok((err as ConflictingEventError).message.includes('Conflicting event detected'));
          return true;
        }
      );
    });

    it('throws ConflictingEventError if incoming event has conflicting args', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const eventA = createSampleDecodedEvent('MedicineRegistered', 2);

      await service.saveEvents([eventA], 1700000000);

      const conflictingEvent: DecodedEvent = {
        ...eventA,
        args: {
          ...eventA.args,
          batchId: '999999999999' // Conflicting arg!
        }
      };

      await assert.rejects(
        () => service.saveEvents([conflictingEvent], 1700000000),
        (err: unknown) => {
          assert.ok(err instanceof ConflictingEventError);
          assert.equal((err as ConflictingEventError).eventId, eventA.eventId);
          assert.ok((err as ConflictingEventError).message.includes('Conflicting event detected'));
          return true;
        }
      );
    });

    it('throws ConflictingEventError if incoming event has conflicting indexedParams', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const eventA = createSampleDecodedEvent('MedicineRegistered', 3);

      await service.saveEvents([eventA], 1700000000);

      const conflictingEvent: DecodedEvent = {
        ...eventA,
        indexedParams: {
          ...eventA.indexedParams,
          medicineId: '0x' + '99'.repeat(32) // Conflicting indexed parameter!
        }
      };

      await assert.rejects(
        () => service.saveEvents([conflictingEvent], 1700000000),
        (err: unknown) => {
          assert.ok(err instanceof ConflictingEventError);
          assert.equal((err as ConflictingEventError).eventId, eventA.eventId);
          assert.ok((err as ConflictingEventError).message.includes('Conflicting event detected'));
          return true;
        }
      );
    });

    it('throws ConflictingEventError if incoming event has conflicting nonIndexedParams', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const eventA = createSampleDecodedEvent('MedicineRegistered', 4);

      await service.saveEvents([eventA], 1700000000);

      const conflictingEvent: DecodedEvent = {
        ...eventA,
        nonIndexedParams: {
          ...eventA.nonIndexedParams,
          manufacturer: '0x' + 'dead'.repeat(10) // Conflicting non-indexed parameter!
        }
      };

      await assert.rejects(
        () => service.saveEvents([conflictingEvent], 1700000000),
        (err: unknown) => {
          assert.ok(err instanceof ConflictingEventError);
          assert.equal((err as ConflictingEventError).eventId, eventA.eventId);
          assert.ok((err as ConflictingEventError).message.includes('Conflicting event detected'));
          return true;
        }
      );
    });

    it('throws ConflictingEventError if incoming event has conflicting entityKeys', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const eventA = createSampleDecodedEvent('MedicineRegistered', 5);

      await service.saveEvents([eventA], 1700000000);

      const conflictingEvent: DecodedEvent = {
        ...eventA,
        entityKeys: ['entity:tampered_id', 'entity:5'] // Conflicting entity key list!
      };

      await assert.rejects(
        () => service.saveEvents([conflictingEvent], 1700000000),
        (err: unknown) => {
          assert.ok(err instanceof ConflictingEventError);
          assert.equal((err as ConflictingEventError).eventId, eventA.eventId);
          assert.ok((err as ConflictingEventError).message.includes('Conflicting event detected'));
          return true;
        }
      );
    });

    it('throws ConflictingEventError if incoming event has conflicting blockNumber or transactionIndex', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const eventA = createSampleDecodedEvent('MedicineRegistered', 6);

      await service.saveEvents([eventA], 1700000000);

      const conflictingEvent: DecodedEvent = {
        ...eventA,
        blockNumber: 999999 // Conflicting blockNumber!
      };

      await assert.rejects(
        () => service.saveEvents([conflictingEvent], 1700000000),
        (err: unknown) => {
          assert.ok(err instanceof ConflictingEventError);
          assert.equal((err as ConflictingEventError).eventId, eventA.eventId);
          return true;
        }
      );
    });

    it('skips rewriting across multiple identical events without any write batch execution', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const events = [
        createSampleDecodedEvent('MedicineRegistered', 10),
        createSampleDecodedEvent('MedicineDispatched', 11),
        createSampleDecodedEvent('MedicineReceived', 12)
      ];

      // Ingest 3 events initially
      await service.saveEvents(events, 1700000000);
      mockDb._resetStats();

      // Re-ingest the same 3 events
      const res = await service.saveEvents(events, 1700000000);
      assert.equal(res.totalEvents, 3);
      assert.equal(res.committedBatches, 0); // No batches committed
      assert.equal(res.eventIds.length, 3);
      assert.equal(mockDb._getBatchCommitCount(), 0);
      assert.equal(mockDb._getDocWriteCount(), 0);
    });

    it('TEST A: three events in one batch, second event concurrently created with identical data, initial batch fails atomically, recovery creates first and third events', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const eventA = createSampleDecodedEvent('MedicineRegistered', 101);
      const eventB = createSampleDecodedEvent('MedicineDispatched', 102);
      const eventC = createSampleDecodedEvent('MedicineReceived', 103);
      const timestamp = Timestamp.fromMillis(1700000000000);
      const indexedAt = Timestamp.now();
      const mappedB = mapDecodedEventToFirestoreEvent(eventB, timestamp, indexedAt);

      // Pre-commit hook: right before batch.commit executes, simulate concurrent process writing eventB identically
      mockDb._setOnBeforeBatchCommit(async () => {
        const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS) || new Map();
        mockDb._collections.set(COLLECTION_BLOCKCHAIN_EVENTS, col);
        col.set(eventB.eventId, { ...mappedB });
      });

      const res = await service.saveEvents([eventA, eventB, eventC], 1700000000);
      assert.equal(res.totalEvents, 3);
      assert.deepEqual(res.eventIds, [eventA.eventId, eventB.eventId, eventC.eventId]);
      assert.equal(res.committedBatches, 1); // Exactly 1 batch commit for [A, C]

      const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS);
      assert.ok(col);
      assert.equal(col.size, 3);
      assert.ok(col.has(eventA.eventId));
      assert.ok(col.has(eventB.eventId));
      assert.ok(col.has(eventC.eventId));
    });

    it('TEST B: three events in one batch, second event concurrently created with conflicting args, throws ConflictingEventError and rolls back completely', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const eventA = createSampleDecodedEvent('MedicineRegistered', 111);
      const eventB = createSampleDecodedEvent('MedicineDispatched', 112);
      const eventC = createSampleDecodedEvent('MedicineReceived', 113);
      const timestamp = Timestamp.fromMillis(1700000000000);
      const indexedAt = Timestamp.now();
      const mappedB = mapDecodedEventToFirestoreEvent(eventB, timestamp, indexedAt);

      // Pre-commit hook: simulate concurrent process writing eventB with conflicting args
      mockDb._setOnBeforeBatchCommit(async () => {
        const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS) || new Map();
        mockDb._collections.set(COLLECTION_BLOCKCHAIN_EVENTS, col);
        col.set(eventB.eventId, {
          ...mappedB,
          args: { ...mappedB.args, tamperedField: true }
        });
      });

      await assert.rejects(
        () => service.saveEvents([eventA, eventB, eventC], 1700000000),
        (err: unknown) => {
          assert.ok(err instanceof ConflictingEventError);
          assert.equal((err as ConflictingEventError).eventId, eventB.eventId);
          assert.ok((err as ConflictingEventError).message.includes('Conflicting event detected'));
          return true;
        }
      );

      // Verify that neither A nor C was written to Firestore
      const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS);
      assert.ok(col);
      assert.equal(col.has(eventA.eventId), false);
      assert.equal(col.has(eventC.eventId), false);
      assert.equal(col.has(eventB.eventId), true); // only the concurrent writer's doc is in DB
    });

    it('TEST C: multiple documents already exist identically, remaining documents are absent, creates all missing documents', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const eventA = createSampleDecodedEvent('MedicineRegistered', 121);
      const eventB = createSampleDecodedEvent('MedicineDispatched', 122);
      const eventC = createSampleDecodedEvent('MedicineReceived', 123);
      const eventD = createSampleDecodedEvent('MedicineDistributed', 124);

      // Pre-populate A and C identically
      const timestamp = Timestamp.fromMillis(1700000000000);
      const indexedAt = Timestamp.now();
      const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS) || new Map();
      mockDb._collections.set(COLLECTION_BLOCKCHAIN_EVENTS, col);
      col.set(eventA.eventId, mapDecodedEventToFirestoreEvent(eventA, timestamp, indexedAt));
      col.set(eventC.eventId, mapDecodedEventToFirestoreEvent(eventC, timestamp, indexedAt));

      mockDb._resetStats();

      const res = await service.saveEvents([eventA, eventB, eventC, eventD], 1700000000);
      assert.equal(res.totalEvents, 4);
      assert.equal(res.committedBatches, 1); // 1 batch commit for [B, D]
      assert.equal(mockDb._getBatchCommitCount(), 1);
      assert.equal(mockDb._getDocWriteCount(), 2); // exactly 2 doc writes: B and D

      assert.equal(col.size, 4);
      assert.ok(col.has(eventA.eventId));
      assert.ok(col.has(eventB.eventId));
      assert.ok(col.has(eventC.eventId));
      assert.ok(col.has(eventD.eventId));
    });

    it('TEST D: handles repeated concurrent collisions during recovery and resolves safely across multiple attempts', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const eventA = createSampleDecodedEvent('MedicineRegistered', 131);
      const eventB = createSampleDecodedEvent('MedicineDispatched', 132);
      const eventC = createSampleDecodedEvent('MedicineReceived', 133);
      const timestamp = Timestamp.fromMillis(1700000000000);
      const indexedAt = Timestamp.now();

      // Hook 1: on attempt 1, simulate B created concurrently
      mockDb._addOnBeforeBatchCommit(async () => {
        const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS) || new Map();
        mockDb._collections.set(COLLECTION_BLOCKCHAIN_EVENTS, col);
        col.set(eventB.eventId, mapDecodedEventToFirestoreEvent(eventB, timestamp, indexedAt));
      });

      // Hook 2: on attempt 2 (retry for [A, C]), simulate C created concurrently
      mockDb._addOnBeforeBatchCommit(async () => {
        const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS) || new Map();
        mockDb._collections.set(COLLECTION_BLOCKCHAIN_EVENTS, col);
        col.set(eventC.eventId, mapDecodedEventToFirestoreEvent(eventC, timestamp, indexedAt));
      });

      const res = await service.saveEvents([eventA, eventB, eventC], 1700000000);
      assert.equal(res.totalEvents, 3);
      assert.equal(res.committedBatches, 1); // 1 batch committed (for A on attempt 3)

      const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS);
      assert.ok(col);
      assert.equal(col.size, 3);
      assert.ok(col.has(eventA.eventId));
      assert.ok(col.has(eventB.eventId));
      assert.ok(col.has(eventC.eventId));
    });

    it('TEST D (exhaustion): throws PartialBatchWriteError when collisions exceed maximum reconciliation attempts', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const eventA = createSampleDecodedEvent('MedicineRegistered', 141);
      const eventB = createSampleDecodedEvent('MedicineDispatched', 142);

      // Add hooks that throw code 6 (ALREADY_EXISTS) on every commit attempt to exhaust all 5 reconciliation attempts
      for (let i = 0; i < 6; i++) {
        mockDb._addOnBeforeBatchCommit(async () => {
          const err = new Error('Simulated persistent ALREADY_EXISTS collision') as Error & {
            code: number;
          };
          err.code = 6;
          throw err;
        });
      }

      await assert.rejects(
        () => service.saveEvents([eventA, eventB], 1700000000),
        (err: unknown) => {
          assert.ok(err instanceof PartialBatchWriteError);
          const partialErr = err as PartialBatchWriteError;
          assert.ok(partialErr.message.includes('Exceeded maximum reconciliation attempts'));
          assert.ok(Array.isArray(partialErr.alreadyPresentEventIds));
          assert.ok(Array.isArray(partialErr.failedEventIds));
          assert.equal(partialErr.failedBatchIndex, 0);
          return true;
        }
      );
    });

    it('partial batch failure reports exact committedBatches, committedEventIds, failedBatchIndex, failedEventIds', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const totalEvents = 600; // Will partition into 3 batches: [250, 250, 100]
      const events: DecodedEvent[] = [];

      for (let i = 0; i < totalEvents; i++) {
        events.push(createSampleDecodedEvent('MedicineRegistered', i));
      }

      // Configure mock to succeed on batch 0 and fail on batch index 1
      mockDb._setFailBatchOnIndex(1);

      await assert.rejects(
        () => service.saveEvents(events, 1700000000),
        (err: unknown) => {
          assert.ok(err instanceof PartialBatchWriteError);
          const partialErr = err as PartialBatchWriteError;
          assert.equal(partialErr.committedBatches, 1);
          assert.equal(partialErr.committedEventIds.length, 250);
          assert.equal(partialErr.failedBatchIndex, 1);
          assert.equal(partialErr.failedEventIds.length, 250);
          assert.ok(partialErr.cause !== undefined);

          // Non-enumerable cause verification
          const desc = Object.getOwnPropertyDescriptor(partialErr, 'cause');
          assert.equal(desc?.enumerable, false);
          assert.ok(!JSON.stringify(partialErr).includes('Simulated transient Firestore'));

          return true;
        }
      );

      // Verify that batch 0 committed 250 documents into storage
      const col = mockDb._collections.get(COLLECTION_BLOCKCHAIN_EVENTS);
      assert.ok(col);
      assert.equal(col.size, 250);
    });

    it('propagates unrelated Firestore errors safely wrapped in PartialBatchWriteError without leaking secrets', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const events = [createSampleDecodedEvent('MedicineRegistered', 30)];

      mockDb._setFailNextBatch(true);

      await assert.rejects(
        () => service.saveEvents(events, 1700000000),
        (err: unknown) => {
          assert.ok(err instanceof PartialBatchWriteError);
          const partialErr = err as PartialBatchWriteError;
          assert.equal(partialErr.committedBatches, 0);
          assert.equal(partialErr.committedEventIds.length, 0);
          assert.equal(partialErr.failedBatchIndex, 0);
          assert.equal(partialErr.failedEventIds.length, 1);
          assert.equal(partialErr.failedEventIds[0], events[0]!.eventId);
          return true;
        }
      );
    });

    it('canonical equality helpers handle case-insensitive hex, sorted entityKeys, and timestamp precision', () => {
      // 1. deepEqualCanonical hex string case-insensitivity
      assert.equal(deepEqualCanonical('0xAbCdEf1234', '0xabcdef1234'), true);
      assert.equal(deepEqualCanonical('0xABCDEF', '0x123456'), false);
      assert.equal(deepEqualCanonical('regular_string', 'REGULAR_STRING'), false);

      // 2. deepEqualCanonical object key ordering
      assert.equal(deepEqualCanonical({ a: 1, b: '0xAA' }, { b: '0xaa', a: 1 }), true);

      // 3. deepEqualCanonical numeric and bigint safe equivalence
      assert.equal(deepEqualCanonical(100n, 100), true);
      assert.equal(deepEqualCanonical(100, 100n), true);

      // 4. areImmutableEventPayloadsEqual ignores mutable indexedAt
      const ts = Timestamp.fromMillis(1700000000000);
      const ev1: FirestoreBlockchainEvent = {
        eventId: '0x' + '11'.repeat(32),
        chainId: 31337,
        contractAddress: '0x' + 'aa'.repeat(20),
        eventName: 'MedicineRegistered',
        blockNumber: 100,
        blockHash: '0x' + 'bb'.repeat(32),
        transactionHash: '0x' + 'cc'.repeat(32),
        transactionIndex: 1,
        logIndex: 0,
        timestamp: ts,
        indexedAt: Timestamp.fromMillis(1700000000000), // Original indexedAt
        args: { medicineId: '0x1234' },
        indexedParams: { medicineId: '0x1234' },
        nonIndexedParams: { name: 'Aspirin' },
        entityKeys: ['entity:2', 'entity:1'],
        canonical: true
      };

      const ev2: FirestoreBlockchainEvent = {
        ...ev1,
        contractAddress: '0x' + 'AA'.repeat(20), // Case difference
        blockHash: '0x' + 'BB'.repeat(32), // Case difference
        transactionHash: '0x' + 'CC'.repeat(32), // Case difference
        indexedAt: Timestamp.fromMillis(1700009999999), // Different indexedAt (mutable)
        entityKeys: ['entity:1', 'entity:2'] // Different order
      };

      assert.equal(areImmutableEventPayloadsEqual(ev1, ev2), true);

      // 5. areImmutableEventPayloadsEqual catches timestamp difference
      const evDiffTime: FirestoreBlockchainEvent = {
        ...ev1,
        timestamp: Timestamp.fromMillis(1700000001000)
      };
      assert.equal(areImmutableEventPayloadsEqual(ev1, evDiffTime), false);

      // 6. isAlreadyExistsError detection
      assert.equal(isAlreadyExistsError({ code: 6 }), true);
      assert.equal(isAlreadyExistsError({ code: 'ALREADY_EXISTS' }), true);
      assert.equal(isAlreadyExistsError(new Error('Document already exists: doc_123')), true);
      assert.equal(isAlreadyExistsError(new Error('Connection reset')), false);
    });
  });

  // =========================================
  // 5. CHECKPOINT MANAGER & OCC
  // =========================================
  describe('5. Checkpoint Manager & Optimistic Concurrency Control (OCC)', () => {
    it('returns null when checkpoint does not exist', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const checkpoint = await service.getCheckpoint(dummyChainId, dummyAddress);
      assert.equal(checkpoint, null);
    });

    it('creates initial checkpoint with version = 1', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const initial: Omit<IndexerCheckpoint, 'version' | 'updatedAt'> = {
        chainId: dummyChainId,
        contractAddress: dummyAddress,
        lastIndexedBlock: 100,
        lastIndexedBlockHash: '0x' + '22'.repeat(32),
        lastFinalizedBlock: 95,
        checkpointTimestamp: Timestamp.fromMillis(1700000000000),
        status: 'SYNCED',
        activeRecoveryJobId: null,
        consecutiveRpcErrors: 0
      };

      const created = await service.createCheckpoint(initial);

      assert.equal(created.version, 1);
      assert.equal(created.chainId, dummyChainId);
      assert.equal(created.contractAddress, dummyAddress.toLowerCase());
      assert.equal(created.lastIndexedBlock, 100);
      assert.ok(created.updatedAt instanceof Timestamp);

      // Retrieve and verify
      const retrieved = await service.getCheckpoint(dummyChainId, dummyAddress);
      assert.ok(retrieved);
      assert.equal(retrieved.version, 1);
      assert.equal(retrieved.lastIndexedBlock, 100);
    });

    it('rejects createCheckpoint if checkpoint already exists', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const initial: Omit<IndexerCheckpoint, 'version' | 'updatedAt'> = {
        chainId: dummyChainId,
        contractAddress: dummyAddress,
        lastIndexedBlock: 100,
        lastIndexedBlockHash: '0x' + '22'.repeat(32),
        lastFinalizedBlock: 95,
        checkpointTimestamp: Timestamp.fromMillis(1700000000000),
        status: 'SYNCED',
        activeRecoveryJobId: null,
        consecutiveRpcErrors: 0
      };

      await service.createCheckpoint(initial);

      await assert.rejects(
        () => service.createCheckpoint(initial),
        (err: unknown) => {
          assert.ok(err instanceof FirestoreError);
          assert.ok((err as FirestoreError).message.includes('already exists'));
          return true;
        }
      );
    });

    it('updates checkpoint successfully when expectedVersion matches and increments version monotonically', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const initial = await service.createCheckpoint({
        chainId: dummyChainId,
        contractAddress: dummyAddress,
        lastIndexedBlock: 100,
        lastIndexedBlockHash: '0x' + '22'.repeat(32),
        lastFinalizedBlock: 95,
        checkpointTimestamp: Timestamp.fromMillis(1700000000000),
        status: 'SYNCED',
        activeRecoveryJobId: null,
        consecutiveRpcErrors: 0
      });

      assert.equal(initial.version, 1);

      // Advance checkpoint with expectedVersion = 1
      const updated = await service.updateCheckpoint(
        {
          ...initial,
          lastIndexedBlock: 150,
          lastIndexedBlockHash: '0x' + '33'.repeat(32),
          status: 'SYNCED'
        },
        1
      );

      assert.equal(updated.version, 2);
      assert.equal(updated.lastIndexedBlock, 150);

      // Retrieve from database and verify persistence
      const current = await service.getCheckpoint(dummyChainId, dummyAddress);
      assert.equal(current!.version, 2);
      assert.equal(current!.lastIndexedBlock, 150);
    });

    it('rejects updateCheckpoint with CheckpointVersionConflictError when expectedVersion does not match', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      const initial = await service.createCheckpoint({
        chainId: dummyChainId,
        contractAddress: dummyAddress,
        lastIndexedBlock: 100,
        lastIndexedBlockHash: '0x' + '22'.repeat(32),
        lastFinalizedBlock: 95,
        checkpointTimestamp: Timestamp.fromMillis(1700000000000),
        status: 'SYNCED',
        activeRecoveryJobId: null,
        consecutiveRpcErrors: 0
      });

      // Attempt to update providing stale expectedVersion = 99
      await assert.rejects(
        () =>
          service.updateCheckpoint(
            {
              ...initial,
              lastIndexedBlock: 200
            },
            99 // Stale expected version!
          ),
        (err: unknown) => {
          assert.ok(err instanceof CheckpointVersionConflictError);
          assert.equal((err as CheckpointVersionConflictError).expectedVersion, 99);
          assert.equal((err as CheckpointVersionConflictError).actualVersion, 1);
          return true;
        }
      );
    });

    it('rejects updateCheckpoint with CheckpointNotFoundError when checkpoint does not exist', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });

      await assert.rejects(
        () =>
          service.updateCheckpoint(
            {
              chainId: 9999,
              contractAddress: dummyAddress,
              lastIndexedBlock: 200,
              lastIndexedBlockHash: '0x' + '22'.repeat(32),
              lastFinalizedBlock: 195,
              checkpointTimestamp: Timestamp.fromMillis(1700000000000),
              status: 'SYNCED',
              activeRecoveryJobId: null,
              consecutiveRpcErrors: 0,
              version: 1
            },
            1
          ),
        CheckpointNotFoundError
      );
    });

    it('validates checkpoint ID generation strictly', () => {
      assert.equal(
        computeCheckpointId(31337, dummyAddress),
        `31337_${dummyAddress.toLowerCase()}`
      );
      assert.throws(() => computeCheckpointId(-1, dummyAddress), InvalidMetadataError);
      assert.throws(() => computeCheckpointId(0, dummyAddress), InvalidMetadataError);
      assert.throws(() => computeCheckpointId(31337, 'invalid-address'), InvalidMetadataError);
    });
  });

  // =========================================
  // 6. FIREBASE ADMIN CONFIG & SANITIZATION
  // =========================================
  describe('6. Firebase Admin Initialization & Sanitization', () => {
    it('creates uninitialized service and fails fast with FirestoreAuthError on operation when project ID is missing and none in environment', async () => {
      // Clear env vars temporarily
      const origProject = process.env.FIREBASE_PROJECT_ID;
      const origGCloud = process.env.GOOGLE_CLOUD_PROJECT;
      delete process.env.FIREBASE_PROJECT_ID;
      delete process.env.GOOGLE_CLOUD_PROJECT;

      try {
        const service = createFirestoreService({
          config: {
            rpcUrl: 'http://127.0.0.1:8545',
            chainId: 31337,
            contractAddress: dummyAddress,
            finalityMode: 'CONFIRMATION_DEPTH',
            blockConfirmations: 1,
            maxLagBlocks: 12,
            staleTimeoutMs: 900000,
            pollIntervalMs: 3000,
            blockChunkSize: 500,
            rpcTimeoutMs: 10000,
            rpcMaxRetries: 3,
            rpcRetryDelayMs: 500
          }
        });

        assert.equal(service.isInitialized(), false);
        await assert.rejects(
          () => service.getCheckpoint(31337, dummyAddress),
          (err: unknown) => {
            assert.ok(err instanceof FirestoreAuthError);
            assert.ok((err as FirestoreAuthError).message.includes('Missing Firebase Project ID'));
            return true;
          }
        );
      } finally {
        if (origProject) process.env.FIREBASE_PROJECT_ID = origProject;
        if (origGCloud) process.env.GOOGLE_CLOUD_PROJECT = origGCloud;
      }
    });

    it('fails fast with FirestoreAuthError when serviceAccountPath does not exist', () => {
      assert.throws(
        () =>
          createFirestoreService({
            config: {
              rpcUrl: 'http://127.0.0.1:8545',
              chainId: 31337,
              contractAddress: dummyAddress,
              finalityMode: 'CONFIRMATION_DEPTH',
              blockConfirmations: 1,
              maxLagBlocks: 12,
              staleTimeoutMs: 900000,
              pollIntervalMs: 3000,
              blockChunkSize: 500,
              rpcTimeoutMs: 10000,
              rpcMaxRetries: 3,
              rpcRetryDelayMs: 500,
              firebaseProjectId: 'test-project',
              serviceAccountPath: './non-existent-secret-key-12345.json'
            }
          }),
        (err: unknown) => {
          assert.ok(err instanceof FirestoreAuthError);
          assert.ok((err as FirestoreAuthError).message.includes('Service account file not found'));
          return true;
        }
      );
    });

    it('preserves cause non-enumerably in FirestoreError', () => {
      const rawError = new Error('Database connection failed secret=ABC123XYZ');
      const firestoreErr = new FirestoreError('Sanitized error message', rawError);

      assert.equal(firestoreErr.cause, rawError);
      const descriptor = Object.getOwnPropertyDescriptor(firestoreErr, 'cause');
      assert.equal(descriptor?.enumerable, false);
      assert.ok(!JSON.stringify(firestoreErr).includes('ABC123XYZ'));
      assert.ok(!Object.keys(firestoreErr).includes('cause'));
    });
  });

  // =========================================
  // 7. ATOMIC LEASE FENCING & EXPIRATION BOUNDARIES
  // =========================================
  describe('7. Atomic Lease Fencing & Expiration Boundaries (Step 4)', () => {
    it('commits fenced saveEvents & updateCheckpoint when lease is active and unexpired', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      let now = 1700000000_000;
      const checkpoint = await service.createCheckpoint({
        chainId: 31337,
        contractAddress: dummyAddress,
        lastIndexedBlock: 99,
        lastIndexedBlockHash: '0x' + '11'.repeat(32),
        lastFinalizedBlock: 100,
        checkpointTimestamp: Timestamp.fromMillis(1700000000_000),
        status: 'INGESTING',
        activeRecoveryJobId: null,
        consecutiveRpcErrors: 0,
        hasIndexedBlocks: true,
        coldStartBlock: null,
        leaseOwnerId: 'worker-a',
        leaseExpiresAt: Timestamp.fromMillis(now + 60_000)
      });

      const fencing: LeaseFencingToken = {
        checkpointId: computeCheckpointId(31337, dummyAddress),
        expectedVersion: checkpoint.version,
        leaseOwnerId: 'worker-a',
        safetyMarginMs: 10_000,
        nowMs: () => now
      };

      const res = await service.saveEvents(
        [createSampleDecodedEvent('MedicineRegistered', 0)],
        1700000000,
        { leaseFencing: fencing }
      );
      assert.equal(res.totalEvents, 1);
      assert.equal(res.committedBatches, 1);

      const updated = await service.updateCheckpoint(
        {
          ...checkpoint,
          lastIndexedBlock: 100,
          status: 'SYNCED',
          leaseOwnerId: null,
          leaseExpiresAt: null
        },
        checkpoint.version,
        { leaseFencing: fencing }
      );
      assert.equal(updated.version, 2);
      assert.equal(updated.status, 'SYNCED');
    });

    it('rejects expired lease without takeover, inside safety guard band, and malformed leaseExpiresAt with zero writes', async () => {
      const service = createFirestoreService({ firestoreInstance: mockDb });
      let now = 1700000000_000;
      const cp = await service.createCheckpoint({
        chainId: 31337,
        contractAddress: dummyAddress,
        lastIndexedBlock: 100,
        lastIndexedBlockHash: '0x' + '22'.repeat(32),
        lastFinalizedBlock: 100,
        checkpointTimestamp: Timestamp.fromMillis(1700000000_000),
        status: 'INGESTING',
        activeRecoveryJobId: null,
        consecutiveRpcErrors: 0,
        leaseOwnerId: 'worker-a',
        leaseExpiresAt: Timestamp.fromMillis(now + 60_000)
      });

      const fencing: LeaseFencingToken = {
        checkpointId: computeCheckpointId(31337, dummyAddress),
        expectedVersion: cp.version,
        leaseOwnerId: 'worker-a',
        safetyMarginMs: 10_000,
        nowMs: () => now
      };

      // Move clock into [T_exp - safetyMarginMs, T_exp] guard band (no Worker B takeover yet!)
      now = 1700000000_000 + 50_000;
      const ev = createSampleDecodedEvent('MedicineRegistered', 1);
      await assert.rejects(
        () => service.saveEvents([ev], 1700000000, { leaseFencing: fencing }),
        LeaseFencingError
      );
      // Move strictly past T_exp (still no takeover: version=1, owner=worker-a)
      now = 1700000000_000 + 65_000;
      await assert.rejects(
        () => service.saveEvents([ev], 1700000000, { leaseFencing: fencing }),
        LeaseFencingError
      );
      await assert.rejects(
        () =>
          service.updateCheckpoint(
            { ...cp, lastIndexedBlock: 101, status: 'SYNCED' },
            cp.version,
            { leaseFencing: fencing }
          ),
        LeaseFencingError
      );
      // Zero event documents created and checkpoint untouched
      assert.equal((await mockDb.collection(COLLECTION_BLOCKCHAIN_EVENTS).doc(ev.eventId).get()).exists, false);
      assert.equal((await service.getCheckpoint(31337, dummyAddress))!.lastIndexedBlock, 100);

      // Missing leaseExpiresAt must also fail closed
      now = 1700000000_000;
      await mockDb
        .collection(COLLECTION_INDEXER_CHECKPOINTS)
        .doc(fencing.checkpointId)
        .set({ ...cp, leaseExpiresAt: null });
      await assert.rejects(
        () => service.saveEvents([ev], 1700000000, { leaseFencing: fencing }),
        LeaseFencingError
      );
    });

    it('enforces server readTime lower bound, synchronous pre-write expiry check, and retry takeover conflict', async () => {
      const store = new Map<string, Map<string, Record<string, unknown>>>();
      const getCol = (n: string) => {
        if (!store.has(n)) store.set(n, new Map());
        return store.get(n)!;
      };

      let localNow = 1700000000_000;
      let snapReadTimeMs = 1700000000_000;
      let forceRetryOnce = false;
      let onFirstTxAttemptConflict: (() => void) | null = null;
      let advanceClockDuringSecondEventRead = false;

      const fencedMockDb = {
        collection(colName: string) {
          return {
            doc(id: string) {
              return { id, colName };
            }
          };
        },
        async runTransaction<T>(fn: (tx: {
          get(ref: { id: string; colName: string }): Promise<{
            exists: boolean;
            readTime: Timestamp;
            data(): Record<string, unknown> | undefined;
          }>;
          set(ref: { id: string; colName: string }, data: Record<string, unknown>): void;
        }) => Promise<T>): Promise<T> {
          for (let attempt = 1; attempt <= 3; attempt++) {
            const staged: Array<() => void> = [];
            const tx = {
              async get(ref: { id: string; colName: string }) {
                if (advanceClockDuringSecondEventRead && ref.colName === COLLECTION_BLOCKCHAIN_EVENTS) {
                  // Simulate delay between reading checkpoint (valid) and queuing writes
                  localNow = 1700000000_000 + 55_000;
                }
                const data = getCol(ref.colName).get(ref.id);
                return {
                  exists: data !== undefined,
                  readTime: Timestamp.fromMillis(snapReadTimeMs),
                  data: () => (data ? { ...data } : undefined)
                };
              },
              set(ref: { id: string; colName: string }, data: Record<string, unknown>) {
                staged.push(() => {
                  getCol(ref.colName).set(ref.id, { ...data });
                });
              }
            };
            const res = await fn(tx);
            if (forceRetryOnce && attempt === 1) {
              forceRetryOnce = false;
              if (onFirstTxAttemptConflict) {
                onFirstTxAttemptConflict();
                onFirstTxAttemptConflict = null;
              }
              continue; // Simulate Firestore transaction retry before commit
            }
            for (const w of staged) w();
            return res;
          }
          throw new Error('Exhausted mock tx retries');
        }
      } as unknown as FirebaseFirestore.Firestore;

      const service = createFirestoreService({ firestoreInstance: fencedMockDb });
      const checkpointId = computeCheckpointId(31337, dummyAddress);
      const cp = await service.createCheckpoint({
        chainId: 31337,
        contractAddress: dummyAddress,
        lastIndexedBlock: 50,
        lastIndexedBlockHash: '0x' + '33'.repeat(32),
        lastFinalizedBlock: 50,
        checkpointTimestamp: Timestamp.fromMillis(1700000000_000),
        status: 'INGESTING',
        activeRecoveryJobId: null,
        consecutiveRpcErrors: 0,
        leaseOwnerId: 'worker-a',
        leaseExpiresAt: Timestamp.fromMillis(localNow + 60_000)
      });

      const fencing: LeaseFencingToken = {
        checkpointId,
        expectedVersion: cp.version,
        leaseOwnerId: 'worker-a',
        safetyMarginMs: 10_000,
        nowMs: () => localNow
      };

      // 1. Server readTime ahead of lagging local clock triggers expiry fence
      snapReadTimeMs = localNow + 52_000;
      const ev1 = createSampleDecodedEvent('MedicineRegistered', 10);
      await assert.rejects(
        () => service.saveEvents([ev1], 1700000000, { leaseFencing: fencing }),
        LeaseFencingError
      );
      assert.equal(getCol(COLLECTION_BLOCKCHAIN_EVENTS).has(ev1.eventId), false);

      // 2. Synchronous pre-write check catches stall inside transaction before writes are queued
      snapReadTimeMs = 1700000000_000;
      localNow = 1700000000_000;
      advanceClockDuringSecondEventRead = true;
      await assert.rejects(
        () => service.saveEvents([ev1], 1700000000, { leaseFencing: fencing }),
        LeaseFencingError
      );
      assert.equal(getCol(COLLECTION_BLOCKCHAIN_EVENTS).has(ev1.eventId), false);
      advanceClockDuringSecondEventRead = false;

      // 3. Transaction retry after Worker B takeover aborts Worker A's commit cleanly
      localNow = 1700000000_000;
      forceRetryOnce = true;
      onFirstTxAttemptConflict = () => {
        const cur = getCol(COLLECTION_INDEXER_CHECKPOINTS).get(checkpointId)!;
        getCol(COLLECTION_INDEXER_CHECKPOINTS).set(checkpointId, {
          ...cur,
          version: 2,
          leaseOwnerId: 'worker-b'
        });
      };
      await assert.rejects(
        () => service.saveEvents([ev1], 1700000000, { leaseFencing: fencing }),
        LeaseFencingError
      );
      assert.equal(getCol(COLLECTION_BLOCKCHAIN_EVENTS).has(ev1.eventId), false);
    });
  });
});
