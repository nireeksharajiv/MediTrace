import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { Timestamp } from 'firebase-admin/firestore';
import { EVENT_TOPIC_HASHES, MEDITRACE_ABI, type MediTraceEventName } from '../src/contracts/index.js';
import { computeEventId, type DecodedEvent } from '../src/events/index.js';
import {
  COLLECTION_INDEXER_CHECKPOINTS,
  computeCheckpointId,
  InvalidTimestampError,
  type LeaseFencingToken
} from '../src/firestore/index.js';
import {
  classifyRpcError,
  RpcAuthError,
  RpcRateLimitError,
  type RpcClient
} from '../src/rpc/index.js';
import {
  BatchIdentityMismatchError,
  CalldataVerificationError,
  COLLECTION_BATCHES,
  COLLECTION_DEFECT_REPORTS,
  COLLECTION_MATERIALIZED_EVENT_RECEIPTS,
  COLLECTION_MEDICINE_UNITS,
  COLLECTION_PARTICIPANTS,
  COLLECTION_TRANSFER_AUTHORIZATIONS,
  compareEventOrders,
  computeEffectiveSafetyStatus,
  ConflictingEntityIdentityError,
  ConflictingEventOrderError,
  ConflictingNonceError,
  CorruptedDocumentError,
  createStateMaterializationEngine,
  deriveGlobalBatchKey,
  deriveMedicineId,
  deriveMfrBatchKey,
  DistributorMismatchError,
  EntityNotFoundError,
  EventTimestampMismatchError,
  globalBatchDocId,
  InconsistentMaterializationStateError,
  InconsistentPersistedStateError,
  InvalidLifecycleTransitionError,
  InvalidOrderError,
  InvalidSafetyStatusError,
  MaterializationError,
  MaterializationReceiptIntegrityError,
  MEDITRACE_STEP5_INTERFACE,
  mfrBatchDocId,
  parseAndValidateCanonicalEventId,
  parseExpiryToEndOfDayTimestamp,
  REPORT_DEFECT_SELECTOR,
  RpcVerificationError,
  StaleEventError,
  StaleLeaseFencingError,
  transferAuthorizationDocId,
  validateAppliedOrder,
  validateBatchDocument,
  validateFirestoreTimestamp,
  validateMedicineUnitDocument,
  validateParticipantDocument,
  type BatchDocument,
  type MedicineUnitDocument,
  type ParticipantDocument
} from '../src/materialization/index.js';

// =========================================
// HERMETIC MOCK FIRESTORE WITH TRANSACTION TELEMETRY
// =========================================

interface TxMetrics {
  reads: number;
  writes: number;
  readAfterWriteViolation: boolean;
}

function createInstrumentedMockFirestore() {
  const collections = new Map<string, Map<string, Record<string, unknown>>>();

  function getColMap(name: string): Map<string, Record<string, unknown>> {
    let col = collections.get(name);
    if (!col) {
      col = new Map<string, Record<string, unknown>>();
      collections.set(name, col);
    }
    return col;
  }

  let totalWrites = 0;
  let insideTransaction = false;
  const txHistory: TxMetrics[] = [];

  const mockDb = {
    _collections: collections,
    _getDoc(colName: string, docId: string): Record<string, unknown> | undefined {
      return getColMap(colName).get(docId);
    },
    _setDoc(colName: string, docId: string, data: Record<string, unknown>): void {
      getColMap(colName).set(docId, { ...data });
    },
    _deleteDoc(colName: string, docId: string): void {
      getColMap(colName).delete(docId);
    },
    _getTotalWrites(): number {
      return totalWrites;
    },
    _resetWriteCount(): void {
      totalWrites = 0;
    },
    _getLastTxMetrics(): TxMetrics | undefined {
      return txHistory[txHistory.length - 1];
    },
    _getAllTxMetrics(): TxMetrics[] {
      return [...txHistory];
    },
    _isInsideTransaction(): boolean {
      return insideTransaction;
    },

    collection(colName: string) {
      return {
        doc(docId: string) {
          return {
            id: docId,
            colName,
            async get() {
              const data = getColMap(colName).get(docId);
              return {
                exists: data !== undefined,
                data: () => (data ? { ...data } : undefined)
              };
            }
          };
        }
      };
    },

    async runTransaction<T>(
      fn: (tx: {
        get(ref: { id: string; colName: string }): Promise<{
          exists: boolean;
          data(): Record<string, unknown> | undefined;
        }>;
        set(ref: { id: string; colName: string }, data: Record<string, unknown>): void;
      }) => Promise<T>
    ): Promise<T> {
      const stagedWrites: Array<() => void> = [];
      const metrics: TxMetrics = { reads: 0, writes: 0, readAfterWriteViolation: false };

      const tx = {
        async get(ref: { id: string; colName: string }) {
          if (metrics.writes > 0) {
            metrics.readAfterWriteViolation = true;
            throw new Error('READ_AFTER_WRITE_VIOLATION');
          }
          metrics.reads++;
          const data = getColMap(ref.colName).get(ref.id);
          return {
            exists: data !== undefined,
            data: () => (data ? { ...data } : undefined)
          };
        },
        set(ref: { id: string; colName: string }, data: Record<string, unknown>) {
          metrics.writes++;
          stagedWrites.push(() => {
            getColMap(ref.colName).set(ref.id, { ...data });
          });
        }
      };

      insideTransaction = true;
      try {
        const result = await fn(tx);
        for (const applyWrite of stagedWrites) {
          applyWrite();
        }
        totalWrites += stagedWrites.length;
        txHistory.push(metrics);
        return result;
      } catch (err) {
        // Atomic rollback: zero writes applied on failure
        metrics.writes = 0;
        txHistory.push(metrics);
        throw err;
      } finally {
        insideTransaction = false;
      }
    }
  };

  return mockDb as unknown as FirebaseFirestore.Firestore & typeof mockDb;
}

// =========================================
// MOCK RPC CLIENT & FIXTURE BUILDERS
// =========================================

const CHAIN_ID = 31337;
const CONTRACT_ADDRESS = '0x5FbDB2315678afecb367f032d93F642f64180aa3'.toLowerCase();
const ADMIN_ADDR = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'.toLowerCase();
const MFR_ADDR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'.toLowerCase();
const DIST_ADDR = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'.toLowerCase();
const REPORTER_ADDR = '0x90F79bf6EB2c4f870365E785982E1f101E93b906'.toLowerCase();

const SAMPLE_GTIN = '08901234567890';
const SAMPLE_SERIAL = 'SNTEST000001';
const SAMPLE_BATCH = 'BATCHTEST001';
const SAMPLE_EXPIRY = '2028-12-31';
const SAMPLE_MEDICINE_ID = deriveMedicineId(SAMPLE_GTIN, SAMPLE_SERIAL);
const SAMPLE_MFR_KEY = deriveMfrBatchKey(MFR_ADDR, SAMPLE_GTIN, SAMPLE_BATCH);
const SAMPLE_GLOBAL_KEY = deriveGlobalBatchKey(SAMPLE_GTIN, SAMPLE_BATCH);
const BASE_TS = 1780000000;

function makeHash(seed: number): string {
  return '0x' + seed.toString(16).padStart(64, 'a');
}

function makeEvent<N extends MediTraceEventName>(
  eventName: N,
  args: DecodedEvent<N>['args'],
  order: { blockNumber?: number; transactionIndex?: number; logIndex?: number; seed?: number } = {}
): DecodedEvent<N> {
  const blockNumber = order.blockNumber ?? 100;
  const transactionIndex = order.transactionIndex ?? 0;
  const logIndex = order.logIndex ?? 0;
  const seed = order.seed ?? blockNumber * 100 + logIndex + 1;
  const blockHash = makeHash(seed);
  const transactionHash = makeHash(seed + 5000);
  const eventId = computeEventId(CHAIN_ID, CONTRACT_ADDRESS, blockHash, transactionHash, logIndex);

  return {
    eventId,
    eventName,
    signature: `${eventName}(...)`,
    topic0: EVENT_TOPIC_HASHES[eventName].toLowerCase(),
    chainId: CHAIN_ID,
    contractAddress: CONTRACT_ADDRESS,
    blockHash,
    blockNumber,
    transactionHash,
    transactionIndex,
    logIndex,
    args,
    indexedParams: {},
    nonIndexedParams: {},
    entityKeys: []
  };
}

interface MockRpcControllers {
  getMedicineHandler?: (req: { to?: string; data?: string; blockTag?: unknown }) => Promise<string>;
  getTransactionHandler?: (hash: string) => Promise<unknown>;
  getTransactionReceiptHandler?: (hash: string) => Promise<unknown>;
}

function createMockRpcClient(
  mockDb: ReturnType<typeof createInstrumentedMockFirestore>,
  controllers: MockRpcControllers = {}
): RpcClient & { callCount: number } {
  const state = { callCount: 0 };

  const provider = {
    async call(txReq: { to?: string; data?: string; blockTag?: unknown }) {
      assert.equal(
        mockDb._isInsideTransaction(),
        false,
        'RPC call must NEVER execute inside a Firestore transaction'
      );
      state.callCount++;
      if (controllers.getMedicineHandler) {
        return controllers.getMedicineHandler(txReq);
      }
      const encoded = MEDITRACE_STEP5_INTERFACE.encodeFunctionResult('getMedicine', [
        {
          gtin: SAMPLE_GTIN,
          serialNumber: SAMPLE_SERIAL,
          batchNumber: SAMPLE_BATCH,
          expiryDate: SAMPLE_EXPIRY,
          status: 1n,
          registeredBy: MFR_ADDR,
          dispatchedTo: ethers.ZeroAddress,
          registeredAt: BigInt(BASE_TS),
          dispatchedAt: 0n,
          receivedAt: 0n
        }
      ]);
      return encoded;
    },
    async getTransaction(hash: string) {
      assert.equal(
        mockDb._isInsideTransaction(),
        false,
        'RPC getTransaction must NEVER execute inside a Firestore transaction'
      );
      state.callCount++;
      if (controllers.getTransactionHandler) {
        return controllers.getTransactionHandler(hash);
      }
      return null;
    },
    async getTransactionReceipt(hash: string) {
      assert.equal(
        mockDb._isInsideTransaction(),
        false,
        'RPC getTransactionReceipt must NEVER execute inside a Firestore transaction'
      );
      state.callCount++;
      if (controllers.getTransactionReceiptHandler) {
        return controllers.getTransactionReceiptHandler(hash);
      }
      return null;
    }
  };

  return {
    provider: provider as unknown as ethers.JsonRpcProvider,
    sanitizedUrl: 'http://127.0.0.1:8545',
    get callCount() {
      return state.callCount;
    },
    getNetwork: async () => ({ chainId: BigInt(CHAIN_ID) } as ethers.Network),
    getBlockNumber: async () => 100,
    getBlock: async () => null,
    getCode: async () => '0x1234',
    send: async () => null,
    validateConnection: async () => {
      throw new Error('Not needed in Step 5 unit test');
    }
  };
}

function buildValidDefectRpcControllers(
  event: DecodedEvent<'DefectReported'>,
  manufacturerAddr: string
): MockRpcControllers {
  const txData = MEDITRACE_STEP5_INTERFACE.encodeFunctionData('reportDefect', [
    manufacturerAddr,
    event.args.gtin,
    event.args.batchNumber,
    event.args.reason,
    event.args.evidenceURI
  ]);

  const encodedLog = MEDITRACE_STEP5_INTERFACE.encodeEventLog('DefectReported', [
    event.args.mfrBatchKey,
    event.args.reporter,
    event.args.gtin,
    event.args.batchNumber,
    event.args.reason,
    event.args.evidenceURI,
    BigInt(event.args.timestamp)
  ]);

  return {
    getTransactionHandler: async () => ({
      hash: event.transactionHash,
      to: CONTRACT_ADDRESS,
      from: event.args.reporter,
      data: txData
    }),
    getTransactionReceiptHandler: async () => ({
      hash: event.transactionHash,
      status: 1,
      blockNumber: event.blockNumber,
      blockHash: event.blockHash,
      logs: [
        {
          index: event.logIndex,
          address: CONTRACT_ADDRESS,
          topics: encodedLog.topics,
          data: encodedLog.data
        }
      ]
    })
  };
}

// =========================================
// TEST SUITE
// =========================================

describe('MediTrace Phase 3C — Step 5: State Materialization Engine', () => {
  let mockDb: ReturnType<typeof createInstrumentedMockFirestore>;

  beforeEach(() => {
    mockDb = createInstrumentedMockFirestore();
  });

  // -----------------------------------------
  // 1. CANONICAL EVENT ID, APPLIED ORDER & TIMESTAMP VALIDATORS
  // -----------------------------------------
  describe('1. Canonical Event ID, AppliedOrder & Timestamp Validation', () => {
    it('accepts valid canonical Step 2 event ID format and rejects raw 32-byte hashes', () => {
      const validId = computeEventId(
        CHAIN_ID,
        CONTRACT_ADDRESS,
        makeHash(1),
        makeHash(2),
        3
      );
      const parsed = parseAndValidateCanonicalEventId(validId);
      assert.equal(parsed.chainId, CHAIN_ID);
      assert.equal(parsed.contractAddress, CONTRACT_ADDRESS);
      assert.equal(parsed.logIndex, 3);

      // Must reject Revision 14 regex format (/^0x[0-9a-f]{64}$/i)
      assert.throws(() => parseAndValidateCanonicalEventId(makeHash(1)), CorruptedDocumentError);
      // Reject bad chainId, leading zeros, invalid address, bad hashes, negative logIndex, whitespace
      assert.throws(
        () => parseAndValidateCanonicalEventId(`0_${CONTRACT_ADDRESS}_${makeHash(1)}_${makeHash(2)}_0`),
        CorruptedDocumentError
      );
      assert.throws(
        () => parseAndValidateCanonicalEventId(`01_${CONTRACT_ADDRESS}_${makeHash(1)}_${makeHash(2)}_0`),
        CorruptedDocumentError
      );
      assert.throws(
        () => parseAndValidateCanonicalEventId(`31337_0xinvalid_${makeHash(1)}_${makeHash(2)}_0`),
        CorruptedDocumentError
      );
      assert.throws(
        () => parseAndValidateCanonicalEventId(`31337_${CONTRACT_ADDRESS}_${makeHash(1)}_${makeHash(2)}_-1`),
        CorruptedDocumentError
      );
      assert.throws(
        () => parseAndValidateCanonicalEventId(` ${validId} `),
        CorruptedDocumentError
      );
    });

    it('rejects malformed AppliedOrder including eventId logIndex mismatches', () => {
      const validId = computeEventId(CHAIN_ID, CONTRACT_ADDRESS, makeHash(1), makeHash(2), 2);
      const order = validateAppliedOrder({
        blockNumber: 10,
        transactionIndex: 1,
        logIndex: 2,
        eventId: validId
      });
      assert.equal(order.logIndex, 2);

      assert.throws(
        () =>
          validateAppliedOrder({
            blockNumber: 10,
            transactionIndex: 1,
            logIndex: 5, // disagrees with eventId logIndex=2
            eventId: validId
          }),
        InvalidOrderError
      );

      assert.throws(
        () =>
          validateAppliedOrder({
            blockNumber: -1,
            transactionIndex: 0,
            logIndex: 2,
            eventId: validId
          }),
        InvalidOrderError
      );

      assert.throws(
        () =>
          validateAppliedOrder({
            blockNumber: 10,
            transactionIndex: 0,
            logIndex: 0,
            eventId: makeHash(9)
          }),
        InvalidOrderError
      );
    });

    it('validates Firestore Timestamps strictly and sanitizes throwing toMillis errors', () => {
      const validTs = Timestamp.fromMillis(BASE_TS * 1000);
      assert.equal(validateFirestoreTimestamp(validTs, 'createdAt'), validTs);

      assert.throws(() => validateFirestoreTimestamp(null, 'createdAt'), CorruptedDocumentError);
      assert.throws(() => validateFirestoreTimestamp({}, 'createdAt'), CorruptedDocumentError);
      assert.throws(
        () => validateFirestoreTimestamp({ toMillis: () => NaN }, 'createdAt'),
        CorruptedDocumentError
      );
      assert.throws(
        () => validateFirestoreTimestamp({ toMillis: () => Infinity }, 'createdAt'),
        CorruptedDocumentError
      );
      assert.throws(
        () => validateFirestoreTimestamp({ toMillis: () => -1000 }, 'createdAt'),
        CorruptedDocumentError
      );

      try {
        validateFirestoreTimestamp(
          {
            seconds: BASE_TS,
            nanoseconds: 0,
            toMillis() {
              throw new Error('secret https://admin:superSecret@rpc.internal/v3/abc123456789012345');
            }
          },
          'updatedAt'
        );
        assert.fail('Expected CorruptedDocumentError');
      } catch (err) {
        assert.ok(err instanceof CorruptedDocumentError);
        assert.ok(!err.message.includes('superSecret'));
        assert.ok(!err.message.includes('abc123456789012345'));
      }
    });
  });

  // -----------------------------------------
  // 2. REGISTRATION, LIFECYCLE, UNIT & BATCH SAFETY FIRST-TIME MATERIALIZATION
  // -----------------------------------------
  describe('2. First-Time Materialization Across Core Categories', () => {
    it('materializes MedicineRegistered with pre-fetched RPC data, batches, receipt, and read-before-write bounds', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const regEvent = makeEvent('MedicineRegistered', {
        medicineId: SAMPLE_MEDICINE_ID,
        gtin: SAMPLE_GTIN,
        serialNumber: SAMPLE_SERIAL,
        manufacturer: MFR_ADDR
      });

      const result = await engine.materializeEvent(regEvent, BASE_TS);
      assert.equal(result.status, 'MATERIALIZED');
      assert.equal(rpcClient.callCount, 1);

      const metrics = mockDb._getLastTxMetrics()!;
      assert.equal(metrics.readAfterWriteViolation, false);
      assert.equal(metrics.reads, 4);
      assert.equal(metrics.writes, 4);

      const unit = mockDb._getDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID) as unknown as MedicineUnitDocument;
      assert.equal(unit.gtin, SAMPLE_GTIN);
      assert.equal(unit.serialNumber, SAMPLE_SERIAL);
      assert.equal(unit.batchNumber, SAMPLE_BATCH);
      assert.equal(unit.expiryDate, SAMPLE_EXPIRY);
      assert.equal(unit.expiryTimestamp, parseExpiryToEndOfDayTimestamp(SAMPLE_EXPIRY));
      assert.equal(unit.status, 'Registered');
      assert.equal(unit.registeredBy, MFR_ADDR);
      assert.equal(unit.mfrBatchKey, SAMPLE_MFR_KEY);
      assert.equal(unit.globalBatchKey, SAMPLE_GLOBAL_KEY);

      const mfrBatch = mockDb._getDoc(COLLECTION_BATCHES, mfrBatchDocId(SAMPLE_MFR_KEY)) as unknown as BatchDocument;
      assert.equal(mfrBatch.batchType, 'MANUFACTURER');
      assert.equal(mfrBatch.unitCount, 1);
      assert.equal(mfrBatch.safetyStatus, 'NORMAL');

      const globalBatch = mockDb._getDoc(COLLECTION_BATCHES, globalBatchDocId(SAMPLE_GLOBAL_KEY)) as unknown as BatchDocument;
      assert.equal(globalBatch.batchType, 'GLOBAL');
      assert.equal(globalBatch.manufacturer, null);
      assert.equal(globalBatch.unitCount, 1);
    });

    it('materializes full lifecycle MedicineRegistered -> Dispatched -> Received -> ReceivedUnderSafetyHold rejection & hold telemetry', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const regEvent = makeEvent(
        'MedicineRegistered',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          gtin: SAMPLE_GTIN,
          serialNumber: SAMPLE_SERIAL,
          manufacturer: MFR_ADDR
        },
        { blockNumber: 100 }
      );
      await engine.materializeEvent(regEvent, BASE_TS);

      const dispatchEvent = makeEvent(
        'MedicineDispatched',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          manufacturer: MFR_ADDR,
          distributor: DIST_ADDR
        },
        { blockNumber: 105 }
      );
      await engine.materializeEvent(dispatchEvent, BASE_TS + 30);

      let unit = mockDb._getDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID) as unknown as MedicineUnitDocument;
      assert.equal(unit.status, 'Dispatched');
      assert.equal(unit.dispatchedTo, DIST_ADDR);

      const metrics = mockDb._getLastTxMetrics()!;
      assert.equal(metrics.readAfterWriteViolation, false);
      assert.equal(metrics.reads, 2);
      assert.equal(metrics.writes, 2);

      // Receive under safety hold with invalid status enum must fail with zero writes
      mockDb._resetWriteCount();
      const badHoldEvent = makeEvent(
        'MedicineReceivedUnderSafetyHold',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          distributor: DIST_ADDR,
          effectiveSafetyStatus: 3, // invalid
          reason: 'Hold reason',
          timestamp: String(BASE_TS + 60)
        },
        { blockNumber: 110 }
      );
      await assert.rejects(() => engine.materializeEvent(badHoldEvent, BASE_TS + 60), InvalidSafetyStatusError);
      assert.equal(mockDb._getTotalWrites(), 0);

      // Receive under valid safety hold status 2 (RECALLED)
      const holdEvent = makeEvent(
        'MedicineReceivedUnderSafetyHold',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          distributor: DIST_ADDR,
          effectiveSafetyStatus: 2,
          reason: 'Batch recalled in transit',
          timestamp: String(BASE_TS + 60)
        },
        { blockNumber: 110 }
      );
      await engine.materializeEvent(holdEvent, BASE_TS + 60);

      unit = mockDb._getDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID) as unknown as MedicineUnitDocument;
      assert.equal(unit.status, 'Received');
      assert.equal(unit.receivedBy, DIST_ADDR);
      assert.equal(unit.intakeSafetyHold?.holdStatusAtIntake, 'RECALLED');
      assert.equal(unit.intakeSafetyHold?.intakeEventId, holdEvent.eventId);
    });

    it('materializes batch safety events and preserves pre-existing safety restrictions when new unit registers', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const batchQuarEvent = makeEvent(
        'MfrBatchQuarantined',
        {
          mfrBatchKey: SAMPLE_MFR_KEY,
          manufacturer: MFR_ADDR,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Cold chain alert',
          initiator: MFR_ADDR,
          timestamp: String(BASE_TS - 100)
        },
        { blockNumber: 90 }
      );
      await engine.materializeEvent(batchQuarEvent, BASE_TS - 100);

      const globalRecallEvent = makeEvent(
        'GlobalBatchRecalled',
        {
          globalBatchKey: SAMPLE_GLOBAL_KEY,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Contamination recall',
          initiator: ADMIN_ADDR,
          timestamp: String(BASE_TS - 50)
        },
        { blockNumber: 95 }
      );
      await engine.materializeEvent(globalRecallEvent, BASE_TS - 50);

      // Register unit in block 100: unitCount increments to 1, safety flags preserved
      const regEvent = makeEvent(
        'MedicineRegistered',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          gtin: SAMPLE_GTIN,
          serialNumber: SAMPLE_SERIAL,
          manufacturer: MFR_ADDR
        },
        { blockNumber: 100 }
      );
      await engine.materializeEvent(regEvent, BASE_TS);

      const mfrBatch = mockDb._getDoc(COLLECTION_BATCHES, mfrBatchDocId(SAMPLE_MFR_KEY)) as unknown as BatchDocument;
      const globalBatch = mockDb._getDoc(COLLECTION_BATCHES, globalBatchDocId(SAMPLE_GLOBAL_KEY)) as unknown as BatchDocument;
      const unit = mockDb._getDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID) as unknown as MedicineUnitDocument;

      assert.equal(mfrBatch.unitCount, 1);
      assert.equal(mfrBatch.isQuarantined, true);
      assert.equal(mfrBatch.safetyStatus, 'QUARANTINED');

      assert.equal(globalBatch.unitCount, 1);
      assert.equal(globalBatch.isRecalled, true);
      assert.equal(globalBatch.safetyStatus, 'RECALLED');

      // Effective safety resolver: Global recall beats MFR quarantine even when unit is normal
      const effective = computeEffectiveSafetyStatus(unit, mfrBatch, globalBatch, BASE_TS + 10);
      assert.equal(effective.status, 'RECALLED');
      assert.equal(effective.isSafe, false);
    });

    it('enforces 7-stage safety precedence (batch recall beats unit quarantine) and expiry boundary', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      await engine.materializeEvent(
        makeEvent(
          'MedicineRegistered',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            manufacturer: MFR_ADDR
          },
          { blockNumber: 100 }
        ),
        BASE_TS
      );
      await engine.materializeEvent(
        makeEvent(
          'MedicineQuarantined',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            reason: 'Packaging scratch',
            initiator: ADMIN_ADDR,
            timestamp: String(BASE_TS + 10)
          },
          { blockNumber: 101 }
        ),
        BASE_TS + 10
      );
      await engine.materializeEvent(
        makeEvent(
          'MfrBatchRecalled',
          {
            mfrBatchKey: SAMPLE_MFR_KEY,
            manufacturer: MFR_ADDR,
            gtin: SAMPLE_GTIN,
            batchNumber: SAMPLE_BATCH,
            reason: 'Batch impurity',
            initiator: MFR_ADDR,
            timestamp: String(BASE_TS + 20)
          },
          { blockNumber: 102 }
        ),
        BASE_TS + 20
      );

      let unit = mockDb._getDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID) as unknown as MedicineUnitDocument;
      let mfrBatch = mockDb._getDoc(COLLECTION_BATCHES, mfrBatchDocId(SAMPLE_MFR_KEY)) as unknown as BatchDocument;
      let globalBatch = mockDb._getDoc(COLLECTION_BATCHES, globalBatchDocId(SAMPLE_GLOBAL_KEY)) as unknown as BatchDocument;

      // Batch recall takes precedence over unit quarantine
      let safety = computeEffectiveSafetyStatus(unit, mfrBatch, globalBatch, BASE_TS + 30);
      assert.equal(safety.status, 'RECALLED');
      assert.equal(safety.reason, 'Batch impurity');

      // Test quarantine lift on unit never clears recall
      await engine.materializeEvent(
        makeEvent(
          'MedicineRecalled',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            reason: 'Unit confirmed defective',
            initiator: ADMIN_ADDR,
            timestamp: String(BASE_TS + 40)
          },
          { blockNumber: 103 }
        ),
        BASE_TS + 40
      );
      await engine.materializeEvent(
        makeEvent(
          'MedicineQuarantineLifted',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            reason: 'Quarantine lifted',
            initiator: ADMIN_ADDR,
            timestamp: String(BASE_TS + 50)
          },
          { blockNumber: 104 }
        ),
        BASE_TS + 50
      );

      unit = mockDb._getDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID) as unknown as MedicineUnitDocument;
      assert.equal(unit.isQuarantined, false);
      assert.equal(unit.isRecalled, true);

      // Clean unit/batch expiry test at 23:59:59 UTC
      const cleanUnit: MedicineUnitDocument = {
        ...unit,
        isQuarantined: false,
        quarantinedBy: null,
        quarantinedAt: null,
        quarantineLiftReason: null,
        quarantineLiftedAt: null,
        isRecalled: false,
        recallReason: null,
        recalledBy: null,
        recalledAt: null
      };
      const cleanBatch: BatchDocument = {
        ...mfrBatch,
        isQuarantined: false,
        isRecalled: false,
        recallReason: null,
        safetyStatus: 'NORMAL'
      };
      const endOfDay = parseExpiryToEndOfDayTimestamp(SAMPLE_EXPIRY);
      assert.equal(
        computeEffectiveSafetyStatus(cleanUnit, cleanBatch, globalBatch, endOfDay).status,
        'NORMAL'
      );
      assert.equal(
        computeEffectiveSafetyStatus(cleanUnit, cleanBatch, globalBatch, endOfDay + 1).status,
        'EXPIRED'
      );
    });
  });

  // -----------------------------------------
  // 3. PARTICIPANT ROLE TRANSITIONS, STALE ORDERING & CORRUPTED DOCUMENTS
  // -----------------------------------------
  describe('3. Participant Role Transitions, Ordering & Structural Invariants', () => {
    it('preserves independent dual roles and rejects stale events after revocation', async () => {
      const engine = createStateMaterializationEngine({
        db: mockDb,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const authMfrEvent = makeEvent(
        'ManufacturerAuthorized',
        { manufacturer: MFR_ADDR },
        { blockNumber: 5, logIndex: 0 }
      );
      const authDistEvent = makeEvent(
        'DistributorAuthorized',
        { distributor: MFR_ADDR },
        { blockNumber: 8, logIndex: 0 }
      );
      const revokeMfrEvent = makeEvent(
        'ManufacturerRevoked',
        { manufacturer: MFR_ADDR },
        { blockNumber: 10, logIndex: 0 }
      );

      await engine.materializeEvent(authMfrEvent, BASE_TS);
      let participant = mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR) as unknown as ParticipantDocument;
      assert.deepEqual(participant.roles, ['MANUFACTURER']);
      assert.equal(participant.isManufacturer, true);
      assert.equal(participant.isDistributor, false);

      await engine.materializeEvent(authDistEvent, BASE_TS + 10);
      participant = mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR) as unknown as ParticipantDocument;
      assert.deepEqual(participant.roles, ['DISTRIBUTOR', 'MANUFACTURER']);
      assert.equal(participant.isManufacturer, true);
      assert.equal(participant.isDistributor, true);

      await engine.materializeEvent(revokeMfrEvent, BASE_TS + 20);
      participant = mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR) as unknown as ParticipantDocument;
      assert.deepEqual(participant.roles, ['DISTRIBUTOR']);
      assert.equal(participant.isManufacturer, false);
      assert.equal(participant.isDistributor, true);

      // Stale event at block 6 (between 5 and 10) must NOT reactivate Manufacturer!
      mockDb._resetWriteCount();
      const staleAuthMfr = makeEvent(
        'ManufacturerAuthorized',
        { manufacturer: MFR_ADDR },
        { blockNumber: 6, logIndex: 1 }
      );
      await assert.rejects(() => engine.materializeEvent(staleAuthMfr, BASE_TS + 5), StaleEventError);
      assert.equal(mockDb._getTotalWrites(), 0);

      // Historical replay of original receipt at block 5 returns ALREADY_MATERIALIZED cleanly
      const replayRes = await engine.materializeEvent(authMfrEvent, BASE_TS);
      assert.equal(replayRes.status, 'ALREADY_MATERIALIZED');
      assert.equal(mockDb._getTotalWrites(), 0);
    });

    it('rejects impossible transitions, same-order collisions, and corrupted participant docs during replay', async () => {
      const engine = createStateMaterializationEngine({
        db: mockDb,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      // Impossible revocation on uninitialized participant
      const uninitRevoke = makeEvent(
        'ManufacturerRevoked',
        { manufacturer: MFR_ADDR },
        { blockNumber: 1 }
      );
      await assert.rejects(
        () => engine.materializeEvent(uninitRevoke, BASE_TS),
        InconsistentPersistedStateError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      // Valid authorization at block 5
      const authEvent = makeEvent(
        'ManufacturerAuthorized',
        { manufacturer: MFR_ADDR },
        { blockNumber: 5, logIndex: 0 }
      );
      await engine.materializeEvent(authEvent, BASE_TS);

      // Impossible re-authorization at block 7 without revocation
      mockDb._resetWriteCount();
      const doubleAuth = makeEvent(
        'ManufacturerAuthorized',
        { manufacturer: MFR_ADDR },
        { blockNumber: 7, logIndex: 0 }
      );
      await assert.rejects(
        () => engine.materializeEvent(doubleAuth, BASE_TS + 10),
        InconsistentPersistedStateError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      // Same-order collision at block 5 logIndex 0 with different txHash (different eventId)
      const collisionEvent = makeEvent(
        'DistributorAuthorized',
        { distributor: MFR_ADDR },
        { blockNumber: 5, logIndex: 0, seed: 9999 }
      );
      await assert.rejects(
        () => engine.materializeEvent(collisionEvent, BASE_TS),
        ConflictingEventOrderError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      // Corrupt roles array on participant doc and replay existing receipt -> must NOT return ALREADY_MATERIALIZED!
      const stored = mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR)!;
      mockDb._setDoc(COLLECTION_PARTICIPANTS, MFR_ADDR, {
        ...stored,
        roles: ['DISTRIBUTOR'] // contradicts isManufacturer: true, isDistributor: false
      });

      await assert.rejects(() => engine.materializeEvent(authEvent, BASE_TS), CorruptedDocumentError);
      assert.equal(mockDb._getTotalWrites(), 0);

      // Corrupt timestamp on participant doc -> CorruptedDocumentError
      assert.throws(
        () =>
          validateParticipantDocument(
            {
              ...stored,
              createdAt: { toMillis: () => NaN }
            },
            MFR_ADDR
          ),
        CorruptedDocumentError
      );
    });
  });

  // -----------------------------------------
  // 4. DUPLICATE REPLAY, HISTORICAL REPLAY & RECEIPT INTEGRITY
  // -----------------------------------------
  describe('4. Duplicate Replay, Historical Replay & Sanitized Receipt Integrity', () => {
    it('supports clean duplicate & historical replay without RPC calls on MedicineRegistered', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const regEvent = makeEvent(
        'MedicineRegistered',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          gtin: SAMPLE_GTIN,
          serialNumber: SAMPLE_SERIAL,
          manufacturer: MFR_ADDR
        },
        { blockNumber: 100 }
      );
      await engine.materializeEvent(regEvent, BASE_TS);
      assert.equal(rpcClient.callCount, 1);

      // Dispatch advances unitDoc.lastAppliedOrder to block 105
      await engine.materializeEvent(
        makeEvent(
          'MedicineDispatched',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            manufacturer: MFR_ADDR,
            distributor: DIST_ADDR
          },
          { blockNumber: 105 }
        ),
        BASE_TS + 20
      );

      // Historical replay of MedicineRegistered (block 100 < doc.lastAppliedOrder 105)
      mockDb._resetWriteCount();
      const replay = await engine.materializeEvent(regEvent, BASE_TS);
      assert.equal(replay.status, 'ALREADY_MATERIALIZED');
      assert.equal(mockDb._getTotalWrites(), 0);
      assert.equal(rpcClient.callCount, 1); // Zero extra RPC calls on replay!
      assert.equal(mockDb._getLastTxMetrics()!.reads, 4);
    });

    it('rejects tampered receipt metadata and affectedDocumentIds without leaking stored or secret values', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const authEvent = makeEvent('ManufacturerAuthorized', { manufacturer: MFR_ADDR }, { blockNumber: 5 });
      await engine.materializeEvent(authEvent, BASE_TS);

      const storedReceipt = mockDb._getDoc(COLLECTION_MATERIALIZED_EVENT_RECEIPTS, authEvent.eventId)!;
      mockDb._setDoc(COLLECTION_MATERIALIZED_EVENT_RECEIPTS, authEvent.eventId, {
        ...storedReceipt,
        blockHash: '0x' + '99'.repeat(32)
      });

      mockDb._resetWriteCount();
      try {
        await engine.materializeEvent(authEvent, BASE_TS);
        assert.fail('Expected MaterializationReceiptIntegrityError');
      } catch (err) {
        assert.ok(err instanceof MaterializationReceiptIntegrityError);
        assert.equal(err.mismatchField, 'blockHash');
        // Must NEVER include actual stored receipt value in error message
        assert.ok(!err.message.includes('99'.repeat(32)));
      }
      assert.equal(mockDb._getTotalWrites(), 0);

      // Tamper affectedDocumentIds with extraneous document path
      mockDb._setDoc(COLLECTION_MATERIALIZED_EVENT_RECEIPTS, authEvent.eventId, {
        ...storedReceipt,
        affectedDocumentIds: [`${COLLECTION_PARTICIPANTS}/${MFR_ADDR}`, `${COLLECTION_PARTICIPANTS}/${DIST_ADDR}`]
      });
      await assert.rejects(
        () => engine.materializeEvent(authEvent, BASE_TS),
        MaterializationReceiptIntegrityError
      );

      // Restore receipt but make doc.lastAppliedOrder (and historical auth order) behind receipt.appliedOrder -> InconsistentMaterializationStateError
      mockDb._setDoc(COLLECTION_MATERIALIZED_EVENT_RECEIPTS, authEvent.eventId, storedReceipt);
      const olderOrderEventId = computeEventId(CHAIN_ID, CONTRACT_ADDRESS, makeHash(1), makeHash(2), 0);
      const partDoc = mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR)!;
      const olderOrder = {
        blockNumber: 1,
        transactionIndex: 0,
        logIndex: 0,
        eventId: olderOrderEventId
      };
      mockDb._setDoc(COLLECTION_PARTICIPANTS, MFR_ADDR, {
        ...partDoc,
        manufacturerAuthorizedOrder: olderOrder,
        lastAppliedOrder: olderOrder
      });
      await assert.rejects(
        () => engine.materializeEvent(authEvent, BASE_TS),
        InconsistentMaterializationStateError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
    });
  });

  // -----------------------------------------
  // 5. DEFECT REPORTING & 12-GATE CALLDATA FALLBACK
  // -----------------------------------------
  describe('5. DefectReported Calldata Fallback & 12-Gate Verification', () => {
    it('verifies exact reportDefect selector 0x2bda30d7 and materializes pre-registration defect with tx.from reporter', async () => {
      assert.equal(REPORT_DEFECT_SELECTOR, '0x2bda30d7');

      const defectEvent = makeEvent(
        'DefectReported',
        {
          mfrBatchKey: SAMPLE_MFR_KEY,
          reporter: REPORTER_ADDR, // Distinct from MFR_ADDR!
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Blister seal broken',
          evidenceURI: 'ipfs://QmEvidenceHash',
          timestamp: String(BASE_TS)
        },
        { blockNumber: 200 }
      );

      const rpcClient = createMockRpcClient(
        mockDb,
        buildValidDefectRpcControllers(defectEvent, MFR_ADDR)
      );
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const res = await engine.materializeEvent(defectEvent, BASE_TS);
      assert.equal(res.status, 'MATERIALIZED');

      const metrics = mockDb._getLastTxMetrics()!;
      assert.equal(metrics.readAfterWriteViolation, false);
      assert.equal(metrics.reads, 3);
      assert.equal(metrics.writes, 3);

      const batchDoc = mockDb._getDoc(COLLECTION_BATCHES, mfrBatchDocId(SAMPLE_MFR_KEY)) as unknown as BatchDocument;
      assert.equal(batchDoc.manufacturer, MFR_ADDR);
      assert.equal(batchDoc.unitCount, 0);
      assert.equal(batchDoc.defectReportCount, 1);
      assert.equal(batchDoc.safetyStatus, 'NORMAL');

      const defectDoc = mockDb._getDoc(COLLECTION_DEFECT_REPORTS, defectEvent.eventId)!;
      assert.equal(defectDoc.reporter, REPORTER_ADDR);

      // Immutable defect_reports document rejects Outcome C (doc.appliedOrder > receipt.appliedOrder)
      mockDb._resetWriteCount();
      const laterOrderId = computeEventId(CHAIN_ID, CONTRACT_ADDRESS, makeHash(77), makeHash(88), 0);
      mockDb._setDoc(COLLECTION_DEFECT_REPORTS, defectEvent.eventId, {
        ...defectDoc,
        appliedOrder: {
          blockNumber: 999,
          transactionIndex: 0,
          logIndex: 0,
          eventId: laterOrderId
        }
      });
      await assert.rejects(
        () => engine.materializeEvent(defectEvent, BASE_TS),
        InconsistentMaterializationStateError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
    });

    it('rejects DefectReported calldata fallback failures across Gates 2, 3, 5, 12 and sanitizes RPC exceptions', async () => {
      const defectEvent = makeEvent(
        'DefectReported',
        {
          mfrBatchKey: SAMPLE_MFR_KEY,
          reporter: REPORTER_ADDR,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Label misprint',
          evidenceURI: '',
          timestamp: String(BASE_TS)
        },
        { blockNumber: 210 }
      );

      const validControllers = buildValidDefectRpcControllers(defectEvent, MFR_ADDR);

      // Gate 2 failure: wrong tx.to
      {
        const rpcClient = createMockRpcClient(mockDb, {
          ...validControllers,
          getTransactionHandler: async () => {
            const tx = (await validControllers.getTransactionHandler!(defectEvent.transactionHash)) as Record<string, unknown>;
            return { ...tx, to: DIST_ADDR };
          }
        });
        const engine = createStateMaterializationEngine({
          db: mockDb,
          rpcClient,
          contractAddress: CONTRACT_ADDRESS,
          chainId: CHAIN_ID
        });
        await assert.rejects(() => engine.materializeEvent(defectEvent, BASE_TS), CalldataVerificationError);
        assert.equal(mockDb._getTotalWrites(), 0);
      }

      // Gate 3 failure: tx.from !== reporter (e.g. manufacturer instead of reporter)
      {
        const rpcClient = createMockRpcClient(mockDb, {
          ...validControllers,
          getTransactionHandler: async () => {
            const tx = (await validControllers.getTransactionHandler!(defectEvent.transactionHash)) as Record<string, unknown>;
            return { ...tx, from: MFR_ADDR };
          }
        });
        const engine = createStateMaterializationEngine({
          db: mockDb,
          rpcClient,
          contractAddress: CONTRACT_ADDRESS,
          chainId: CHAIN_ID
        });
        await assert.rejects(() => engine.materializeEvent(defectEvent, BASE_TS), CalldataVerificationError);
        assert.equal(mockDb._getTotalWrites(), 0);
      }

      // Gate 5 failure: reverted receipt (status: 0)
      {
        const rpcClient = createMockRpcClient(mockDb, {
          ...validControllers,
          getTransactionReceiptHandler: async () => {
            const r = (await validControllers.getTransactionReceiptHandler!(defectEvent.transactionHash)) as Record<string, unknown>;
            return { ...r, status: 0 };
          }
        });
        const engine = createStateMaterializationEngine({
          db: mockDb,
          rpcClient,
          contractAddress: CONTRACT_ADDRESS,
          chainId: CHAIN_ID
        });
        await assert.rejects(() => engine.materializeEvent(defectEvent, BASE_TS), CalldataVerificationError);
        assert.equal(mockDb._getTotalWrites(), 0);
      }

      // Gate 12 failure: calldata manufacturer produces wrong mfrBatchKey
      {
        const wrongMfrTxData = MEDITRACE_STEP5_INTERFACE.encodeFunctionData('reportDefect', [
          DIST_ADDR, // Wrong manufacturer
          defectEvent.args.gtin,
          defectEvent.args.batchNumber,
          defectEvent.args.reason,
          defectEvent.args.evidenceURI
        ]);
        const rpcClient = createMockRpcClient(mockDb, {
          ...validControllers,
          getTransactionHandler: async () => {
            const tx = (await validControllers.getTransactionHandler!(defectEvent.transactionHash)) as Record<string, unknown>;
            return { ...tx, data: wrongMfrTxData };
          }
        });
        const engine = createStateMaterializationEngine({
          db: mockDb,
          rpcClient,
          contractAddress: CONTRACT_ADDRESS,
          chainId: CHAIN_ID
        });
        await assert.rejects(() => engine.materializeEvent(defectEvent, BASE_TS), CalldataVerificationError);
        assert.equal(mockDb._getTotalWrites(), 0);
      }

      // RPC failure credential sanitization
      {
        const rpcClient = createMockRpcClient(mockDb, {
          getTransactionHandler: async () => {
            throw new Error('HTTP error at https://user:topSecretPass@eth.rpc.io/v2/secretApiKey12345678');
          }
        });
        const engine = createStateMaterializationEngine({
          db: mockDb,
          rpcClient,
          contractAddress: CONTRACT_ADDRESS,
          chainId: CHAIN_ID
        });
        try {
          await engine.materializeEvent(defectEvent, BASE_TS);
          assert.fail('Expected CalldataVerificationError');
        } catch (err) {
          assert.ok(err instanceof CalldataVerificationError);
          assert.ok(!err.message.includes('topSecretPass'));
          assert.ok(!err.message.includes('secretApiKey12345678'));
        }
        assert.equal(mockDb._getTotalWrites(), 0);
      }
    });
  });

  // -----------------------------------------
  // 6. TRANSFER AUTHORIZATION 4-CASE MATRIX & FAILURE PATHS
  // -----------------------------------------
  describe('6. TransferAuthorizationUsed 4-Case Matrix & Zero-Write Failure Paths', () => {
    it('enforces all 4 TransferAuthorizationUsed consistency cases and preserves uint256 nonce precision', async () => {
      const engine = createStateMaterializationEngine({
        db: mockDb,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const bigNonce = '900719925474099312345'; // > Number.MAX_SAFE_INTEGER
      const authEvent = makeEvent(
        'TransferAuthorizationUsed',
        {
          manufacturer: MFR_ADDR,
          distributor: DIST_ADDR,
          nonce: bigNonce
        },
        { blockNumber: 300 }
      );
      const authKey = transferAuthorizationDocId(MFR_ADDR, bigNonce);

      // Case 4: Clean first-time execution
      const res1 = await engine.materializeEvent(authEvent, BASE_TS);
      assert.equal(res1.status, 'MATERIALIZED');
      assert.equal(mockDb._getLastTxMetrics()!.reads, 2);
      assert.equal(mockDb._getLastTxMetrics()!.writes, 2);

      const authDoc = mockDb._getDoc(COLLECTION_TRANSFER_AUTHORIZATIONS, authKey)!;
      assert.equal(authDoc.nonce, bigNonce);

      // Case 1: Clean duplicate replay
      mockDb._resetWriteCount();
      const res2 = await engine.materializeEvent(authEvent, BASE_TS);
      assert.equal(res2.status, 'ALREADY_MATERIALIZED');
      assert.equal(mockDb._getTotalWrites(), 0);

      // Case 3: Receipt missing, audit doc exists for DIFFERENT eventId -> ConflictingNonceError
      mockDb._deleteDoc(COLLECTION_MATERIALIZED_EVENT_RECEIPTS, authEvent.eventId);
      const collidingAuthEvent = makeEvent(
        'TransferAuthorizationUsed',
        {
          manufacturer: MFR_ADDR,
          distributor: DIST_ADDR,
          nonce: bigNonce
        },
        { blockNumber: 305 }
      );
      await assert.rejects(
        () => engine.materializeEvent(collidingAuthEvent, BASE_TS + 10),
        ConflictingNonceError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      // Case 2: Receipt exists, audit doc missing -> InconsistentMaterializationStateError
      mockDb._setDoc(COLLECTION_MATERIALIZED_EVENT_RECEIPTS, authEvent.eventId, res1.receipt as unknown as Record<string, unknown>);
      mockDb._deleteDoc(COLLECTION_TRANSFER_AUTHORIZATIONS, authKey);
      await assert.rejects(
        () => engine.materializeEvent(authEvent, BASE_TS),
        InconsistentMaterializationStateError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
    });

    it('rejects missing entities, RPC timestamp mismatches, wrong distributors, and conflicting identities with zero writes', async () => {
      const rpcClient = createMockRpcClient(mockDb, {
        getMedicineHandler: async () =>
          MEDITRACE_STEP5_INTERFACE.encodeFunctionResult('getMedicine', [
            {
              gtin: SAMPLE_GTIN,
              serialNumber: SAMPLE_SERIAL,
              batchNumber: SAMPLE_BATCH,
              expiryDate: SAMPLE_EXPIRY,
              status: 1n,
              registeredBy: MFR_ADDR,
              dispatchedTo: ethers.ZeroAddress,
              registeredAt: BigInt(BASE_TS + 999), // mismatches BASE_TS
              dispatchedAt: 0n,
              receivedAt: 0n
            }
          ])
      });

      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      // RPC registeredAt mismatch
      await assert.rejects(
        () =>
          engine.materializeEvent(
            makeEvent('MedicineRegistered', {
              medicineId: SAMPLE_MEDICINE_ID,
              gtin: SAMPLE_GTIN,
              serialNumber: SAMPLE_SERIAL,
              manufacturer: MFR_ADDR
            }),
            BASE_TS
          ),
        RpcVerificationError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      // Missing unit on dispatch
      await assert.rejects(
        () =>
          engine.materializeEvent(
            makeEvent('MedicineDispatched', {
              medicineId: SAMPLE_MEDICINE_ID,
              manufacturer: MFR_ADDR,
              distributor: DIST_ADDR
            }),
            BASE_TS
          ),
        EntityNotFoundError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      // Event timestamp mismatch on MedicineQuarantined
      await assert.rejects(
        () =>
          engine.materializeEvent(
            makeEvent('MedicineQuarantined', {
              medicineId: SAMPLE_MEDICINE_ID,
              gtin: SAMPLE_GTIN,
              serialNumber: SAMPLE_SERIAL,
              reason: 'Bad timestamp',
              initiator: ADMIN_ADDR,
              timestamp: String(BASE_TS + 50)
            }),
            BASE_TS
          ),
        EventTimestampMismatchError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      // Batch identity mismatch on MfrBatchQuarantined
      await assert.rejects(
        () =>
          engine.materializeEvent(
            makeEvent('MfrBatchQuarantined', {
              mfrBatchKey: makeHash(999), // mismatched key
              manufacturer: MFR_ADDR,
              gtin: SAMPLE_GTIN,
              batchNumber: SAMPLE_BATCH,
              reason: 'Bad key',
              initiator: MFR_ADDR,
              timestamp: String(BASE_TS)
            }),
            BASE_TS
          ),
        BatchIdentityMismatchError
      );

      // Invalid lifecycle transition & wrong distributor
      const goodRpc = createMockRpcClient(mockDb);
      const goodEngine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient: goodRpc,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });
      await goodEngine.materializeEvent(
        makeEvent(
          'MedicineRegistered',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            manufacturer: MFR_ADDR
          },
          { blockNumber: 10 }
        ),
        BASE_TS
      );

      mockDb._resetWriteCount();
      // Receive before dispatch -> InvalidLifecycleTransitionError
      await assert.rejects(
        () =>
          goodEngine.materializeEvent(
            makeEvent(
              'MedicineReceived',
              {
                medicineId: SAMPLE_MEDICINE_ID,
                distributor: DIST_ADDR
              },
              { blockNumber: 11 }
            ),
            BASE_TS + 1
          ),
        InvalidLifecycleTransitionError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      // Dispatch properly, then attempt receive by wrong distributor
      await goodEngine.materializeEvent(
        makeEvent(
          'MedicineDispatched',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            manufacturer: MFR_ADDR,
            distributor: DIST_ADDR
          },
          { blockNumber: 12 }
        ),
        BASE_TS + 2
      );
      mockDb._resetWriteCount();
      await assert.rejects(
        () =>
          goodEngine.materializeEvent(
            makeEvent(
              'MedicineReceived',
              {
                medicineId: SAMPLE_MEDICINE_ID,
                distributor: REPORTER_ADDR // wrong distributor
              },
              { blockNumber: 13 }
            ),
            BASE_TS + 3
          ),
        DistributorMismatchError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      // Conflicting unit identity when receipt missing on MedicineRegistered
      const regEv = makeEvent(
        'MedicineRegistered',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          gtin: SAMPLE_GTIN,
          serialNumber: SAMPLE_SERIAL,
          manufacturer: MFR_ADDR
        },
        { blockNumber: 10 }
      );
      mockDb._deleteDoc(COLLECTION_MATERIALIZED_EVENT_RECEIPTS, regEv.eventId);
      const conflictRpc = createMockRpcClient(mockDb, {
        getMedicineHandler: async () =>
          MEDITRACE_STEP5_INTERFACE.encodeFunctionResult('getMedicine', [
            {
              gtin: SAMPLE_GTIN,
              serialNumber: SAMPLE_SERIAL,
              batchNumber: 'OTHER_BATCH', // conflicts with stored SAMPLE_BATCH
              expiryDate: SAMPLE_EXPIRY,
              status: 1n,
              registeredBy: MFR_ADDR,
              dispatchedTo: ethers.ZeroAddress,
              registeredAt: BigInt(BASE_TS),
              dispatchedAt: 0n,
              receivedAt: 0n
            }
          ])
      });
      const conflictEngine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient: conflictRpc,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });
      await assert.rejects(
        () => conflictEngine.materializeEvent(regEv, BASE_TS),
        ConflictingEntityIdentityError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
    });
  });

  // -----------------------------------------
  // 7. ORDER COMPARATOR SANITY CHECK
  // -----------------------------------------
  describe('7. Order Comparator Semantics', () => {
    it('compares blockNumber, transactionIndex, logIndex deterministically', () => {
      const id0 = computeEventId(CHAIN_ID, CONTRACT_ADDRESS, makeHash(1), makeHash(2), 0);
      const id1 = computeEventId(CHAIN_ID, CONTRACT_ADDRESS, makeHash(1), makeHash(2), 1);

      const o1 = { blockNumber: 10, transactionIndex: 0, logIndex: 0, eventId: id0 };
      const o2 = { blockNumber: 10, transactionIndex: 0, logIndex: 1, eventId: id1 };
      const o3 = { blockNumber: 11, transactionIndex: 0, logIndex: 0, eventId: id0 };

      assert.equal(compareEventOrders(o1, o1), 0);
      assert.equal(compareEventOrders(o1, o2), -1);
      assert.equal(compareEventOrders(o2, o1), 1);
      assert.equal(compareEventOrders(o2, o3), -1);
    });
  });

  // -----------------------------------------
  // 8. COMPLETE 19-EVENT HANDLERS, EXACT REPLAY & HISTORICAL REPLAY
  // -----------------------------------------
  describe('8. Complete 19-Event Coverage (Happy Paths, Exact & Historical Replays)', () => {
    it('covers MedicineReceived happy path, exact replay, historical replay, and exact-order corruption', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const regEv = makeEvent(
        'MedicineRegistered',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          gtin: SAMPLE_GTIN,
          serialNumber: SAMPLE_SERIAL,
          manufacturer: MFR_ADDR
        },
        { blockNumber: 100 }
      );
      const dispEv = makeEvent(
        'MedicineDispatched',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          manufacturer: MFR_ADDR,
          distributor: DIST_ADDR
        },
        { blockNumber: 105 }
      );
      const recvEv = makeEvent(
        'MedicineReceived',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          distributor: DIST_ADDR
        },
        { blockNumber: 110 }
      );

      await engine.materializeEvent(regEv, BASE_TS);
      await engine.materializeEvent(dispEv, BASE_TS + 10);
      const recvRes = await engine.materializeEvent(recvEv, BASE_TS + 20);
      assert.equal(recvRes.status, 'MATERIALIZED');

      const unit = mockDb._getDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID) as unknown as MedicineUnitDocument;
      assert.equal(unit.status, 'Received');
      assert.equal(unit.receivedBy, DIST_ADDR);
      assert.equal(unit.receivedAt?.seconds, BASE_TS + 20);
      assert.equal(unit.intakeSafetyHold, null);

      // Exact duplicate replay
      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(recvEv, BASE_TS + 20)).status, 'ALREADY_MATERIALIZED');
      // Historical replay of MedicineDispatched after MedicineReceived advanced lastAppliedOrder
      assert.equal((await engine.materializeEvent(dispEv, BASE_TS + 10)).status, 'ALREADY_MATERIALIZED');
      assert.equal(mockDb._getTotalWrites(), 0);

      // Corrupt exact-order receivedAt timestamp -> InconsistentMaterializationStateError
      mockDb._setDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID, {
        ...unit,
        receivedAt: Timestamp.fromMillis((BASE_TS + 99) * 1000)
      });
      await assert.rejects(
        () => engine.materializeEvent(recvEv, BASE_TS + 20),
        InconsistentMaterializationStateError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
    });

    it('covers MedicineReceivedUnderSafetyHold status=1, exact replay, and rejects non-string reason', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      await engine.materializeEvent(
        makeEvent(
          'MedicineRegistered',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            manufacturer: MFR_ADDR
          },
          { blockNumber: 100 }
        ),
        BASE_TS
      );
      await engine.materializeEvent(
        makeEvent(
          'MedicineDispatched',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            manufacturer: MFR_ADDR,
            distributor: DIST_ADDR
          },
          { blockNumber: 105 }
        ),
        BASE_TS + 10
      );

      // Non-string reason rejected before transaction without String() coercion
      mockDb._resetWriteCount();
      const nonStringReasonEv = makeEvent(
        'MedicineReceivedUnderSafetyHold',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          distributor: DIST_ADDR,
          effectiveSafetyStatus: 1,
          reason: { secret: 'obj' } as unknown as string,
          timestamp: String(BASE_TS + 20)
        },
        { blockNumber: 110 }
      );
      await assert.rejects(() => engine.materializeEvent(nonStringReasonEv, BASE_TS + 20), MaterializationError);
      assert.equal(mockDb._getTotalWrites(), 0);

      // Valid status=1 (QUARANTINED)
      const holdEv = makeEvent(
        'MedicineReceivedUnderSafetyHold',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          distributor: DIST_ADDR,
          effectiveSafetyStatus: 1,
          reason: 'Unit quarantine at intake',
          timestamp: String(BASE_TS + 20)
        },
        { blockNumber: 110 }
      );
      await engine.materializeEvent(holdEv, BASE_TS + 20);
      const unit = mockDb._getDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID) as unknown as MedicineUnitDocument;
      assert.equal(unit.intakeSafetyHold?.holdStatusAtIntake, 'QUARANTINED');

      // Exact replay passes with 0 writes
      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(holdEv, BASE_TS + 20)).status, 'ALREADY_MATERIALIZED');
      assert.equal(mockDb._getTotalWrites(), 0);
    });

    it('covers unit quarantine, lift, recall exact/historical replays and rejects invalid lift when unquarantined', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      await engine.materializeEvent(
        makeEvent(
          'MedicineRegistered',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            manufacturer: MFR_ADDR
          },
          { blockNumber: 100 }
        ),
        BASE_TS
      );

      // Lift before quarantine -> InvalidLifecycleTransitionError
      mockDb._resetWriteCount();
      await assert.rejects(
        () =>
          engine.materializeEvent(
            makeEvent(
              'MedicineQuarantineLifted',
              {
                medicineId: SAMPLE_MEDICINE_ID,
                gtin: SAMPLE_GTIN,
                serialNumber: SAMPLE_SERIAL,
                reason: 'Invalid lift',
                initiator: ADMIN_ADDR,
                timestamp: String(BASE_TS + 5)
              },
              { blockNumber: 101 }
            ),
            BASE_TS + 5
          ),
        InvalidLifecycleTransitionError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      const quarEv = makeEvent(
        'MedicineQuarantined',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          gtin: SAMPLE_GTIN,
          serialNumber: SAMPLE_SERIAL,
          reason: 'Cold check',
          initiator: ADMIN_ADDR,
          timestamp: String(BASE_TS + 10)
        },
        { blockNumber: 102 }
      );
      const liftEv = makeEvent(
        'MedicineQuarantineLifted',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          gtin: SAMPLE_GTIN,
          serialNumber: SAMPLE_SERIAL,
          reason: 'Cleared after inspection',
          initiator: ADMIN_ADDR,
          timestamp: String(BASE_TS + 20)
        },
        { blockNumber: 103 }
      );
      const recallEv = makeEvent(
        'MedicineRecalled',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          gtin: SAMPLE_GTIN,
          serialNumber: SAMPLE_SERIAL,
          reason: 'Permanent unit recall',
          initiator: MFR_ADDR,
          timestamp: String(BASE_TS + 30)
        },
        { blockNumber: 104 }
      );

      await engine.materializeEvent(quarEv, BASE_TS + 10);
      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(quarEv, BASE_TS + 10)).status, 'ALREADY_MATERIALIZED');

      await engine.materializeEvent(liftEv, BASE_TS + 20);
      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(liftEv, BASE_TS + 20)).status, 'ALREADY_MATERIALIZED');

      await engine.materializeEvent(recallEv, BASE_TS + 30);
      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(recallEv, BASE_TS + 30)).status, 'ALREADY_MATERIALIZED');
      // Historical replay of quarantine & lift after recall
      assert.equal((await engine.materializeEvent(quarEv, BASE_TS + 10)).status, 'ALREADY_MATERIALIZED');
      assert.equal((await engine.materializeEvent(liftEv, BASE_TS + 20)).status, 'ALREADY_MATERIALIZED');
      assert.equal(mockDb._getTotalWrites(), 0);
    });

    it('covers MfrBatchQuarantineLifted, GlobalBatchQuarantined, GlobalBatchQuarantineLifted, invalid lifts & replays', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const mfrLiftMissing = makeEvent(
        'MfrBatchQuarantineLifted',
        {
          mfrBatchKey: SAMPLE_MFR_KEY,
          manufacturer: MFR_ADDR,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Invalid lift on missing mfr batch',
          initiator: ADMIN_ADDR,
          timestamp: String(BASE_TS - 20)
        },
        { blockNumber: 5 }
      );
      const globalLiftMissing = makeEvent(
        'GlobalBatchQuarantineLifted',
        {
          globalBatchKey: SAMPLE_GLOBAL_KEY,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Invalid lift on missing global batch',
          initiator: ADMIN_ADDR,
          timestamp: String(BASE_TS - 10)
        },
        { blockNumber: 6 }
      );

      // Missing batch cannot be created directly by a quarantine-lift event
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(mfrLiftMissing, BASE_TS - 20),
        InvalidLifecycleTransitionError
      );
      assert.equal(mockDb._getDoc(COLLECTION_BATCHES, mfrBatchDocId(SAMPLE_MFR_KEY)), undefined);
      await assert.rejects(
        () => engine.materializeEvent(globalLiftMissing, BASE_TS - 10),
        InvalidLifecycleTransitionError
      );
      assert.equal(mockDb._getDoc(COLLECTION_BATCHES, globalBatchDocId(SAMPLE_GLOBAL_KEY)), undefined);
      assert.equal(mockDb._getTotalWrites(), 0);

      // Existing unquarantined batches created by MedicineRegistered must also reject quarantine lifts
      await engine.materializeEvent(
        makeEvent(
          'MedicineRegistered',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            manufacturer: MFR_ADDR
          },
          { blockNumber: 8 }
        ),
        BASE_TS
      );
      mockDb._resetWriteCount();
      await assert.rejects(
        () =>
          engine.materializeEvent(
            makeEvent(
              'MfrBatchQuarantineLifted',
              {
                mfrBatchKey: SAMPLE_MFR_KEY,
                manufacturer: MFR_ADDR,
                gtin: SAMPLE_GTIN,
                batchNumber: SAMPLE_BATCH,
                reason: 'Invalid lift on unquarantined mfr batch',
                initiator: ADMIN_ADDR,
                timestamp: String(BASE_TS)
              },
              { blockNumber: 9, logIndex: 0 }
            ),
            BASE_TS
          ),
        InvalidLifecycleTransitionError
      );
      await assert.rejects(
        () =>
          engine.materializeEvent(
            makeEvent(
              'GlobalBatchQuarantineLifted',
              {
                globalBatchKey: SAMPLE_GLOBAL_KEY,
                gtin: SAMPLE_GTIN,
                batchNumber: SAMPLE_BATCH,
                reason: 'Invalid lift on unquarantined global batch',
                initiator: ADMIN_ADDR,
                timestamp: String(BASE_TS)
              },
              { blockNumber: 9, logIndex: 1 }
            ),
            BASE_TS
          ),
        InvalidLifecycleTransitionError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      const mfrQuar = makeEvent(
        'MfrBatchQuarantined',
        {
          mfrBatchKey: SAMPLE_MFR_KEY,
          manufacturer: MFR_ADDR,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'MFR temp spike',
          initiator: MFR_ADDR,
          timestamp: String(BASE_TS)
        },
        { blockNumber: 10 }
      );
      const mfrLift = makeEvent(
        'MfrBatchQuarantineLifted',
        {
          mfrBatchKey: SAMPLE_MFR_KEY,
          manufacturer: MFR_ADDR,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'MFR cleared',
          initiator: ADMIN_ADDR,
          timestamp: String(BASE_TS + 10)
        },
        { blockNumber: 11 }
      );
      const mfrRecall = makeEvent(
        'MfrBatchRecalled',
        {
          mfrBatchKey: SAMPLE_MFR_KEY,
          manufacturer: MFR_ADDR,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'MFR recalled',
          initiator: MFR_ADDR,
          timestamp: String(BASE_TS + 20)
        },
        { blockNumber: 12 }
      );

      await engine.materializeEvent(mfrQuar, BASE_TS);
      await engine.materializeEvent(mfrLift, BASE_TS + 10);
      let mfrBatch = mockDb._getDoc(COLLECTION_BATCHES, mfrBatchDocId(SAMPLE_MFR_KEY)) as unknown as BatchDocument;
      assert.equal(mfrBatch.isQuarantined, false);
      assert.equal(mfrBatch.quarantineLiftReason, 'MFR cleared');
      assert.equal(mfrBatch.safetyStatus, 'NORMAL');

      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(mfrLift, BASE_TS + 10)).status, 'ALREADY_MATERIALIZED');

      await engine.materializeEvent(mfrRecall, BASE_TS + 20);
      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(mfrRecall, BASE_TS + 20)).status, 'ALREADY_MATERIALIZED');
      assert.equal((await engine.materializeEvent(mfrLift, BASE_TS + 10)).status, 'ALREADY_MATERIALIZED');

      // Global batch quarantine -> recall -> lift (recall remains irreversible)
      const gQuar = makeEvent(
        'GlobalBatchQuarantined',
        {
          globalBatchKey: SAMPLE_GLOBAL_KEY,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Global quarantine',
          initiator: ADMIN_ADDR,
          timestamp: String(BASE_TS + 30)
        },
        { blockNumber: 20 }
      );
      const gRecall = makeEvent(
        'GlobalBatchRecalled',
        {
          globalBatchKey: SAMPLE_GLOBAL_KEY,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Global recall',
          initiator: ADMIN_ADDR,
          timestamp: String(BASE_TS + 40)
        },
        { blockNumber: 21 }
      );
      const gLift = makeEvent(
        'GlobalBatchQuarantineLifted',
        {
          globalBatchKey: SAMPLE_GLOBAL_KEY,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Quarantine lifted after recall',
          initiator: ADMIN_ADDR,
          timestamp: String(BASE_TS + 50)
        },
        { blockNumber: 22 }
      );

      await engine.materializeEvent(gQuar, BASE_TS + 30);
      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(gQuar, BASE_TS + 30)).status, 'ALREADY_MATERIALIZED');

      await engine.materializeEvent(gRecall, BASE_TS + 40);
      await engine.materializeEvent(gLift, BASE_TS + 50);
      const gBatch = mockDb._getDoc(COLLECTION_BATCHES, globalBatchDocId(SAMPLE_GLOBAL_KEY)) as unknown as BatchDocument;
      assert.equal(gBatch.isQuarantined, false);
      assert.equal(gBatch.isRecalled, true);
      assert.equal(gBatch.safetyStatus, 'RECALLED'); // recall never cleared by quarantine lift

      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(gLift, BASE_TS + 50)).status, 'ALREADY_MATERIALIZED');
      assert.equal((await engine.materializeEvent(gRecall, BASE_TS + 40)).status, 'ALREADY_MATERIALIZED');
      assert.equal(mockDb._getTotalWrites(), 0);
    });

    it('covers DistributorRevoked with dual-role preservation, replays, stale order, and impossible transitions', async () => {
      const engine = createStateMaterializationEngine({
        db: mockDb,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const authMfr = makeEvent('ManufacturerAuthorized', { manufacturer: MFR_ADDR }, { blockNumber: 1 });
      const authDist = makeEvent('DistributorAuthorized', { distributor: MFR_ADDR }, { blockNumber: 2 });
      const revDist = makeEvent('DistributorRevoked', { distributor: MFR_ADDR }, { blockNumber: 5 });

      await engine.materializeEvent(authMfr, BASE_TS);
      await engine.materializeEvent(authDist, BASE_TS + 1);
      await engine.materializeEvent(revDist, BASE_TS + 2);

      const doc = mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR) as unknown as ParticipantDocument;
      assert.equal(doc.isManufacturer, true);
      assert.equal(doc.isDistributor, false);
      assert.deepEqual(doc.roles, ['MANUFACTURER']);

      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(revDist, BASE_TS + 2)).status, 'ALREADY_MATERIALIZED');
      assert.equal((await engine.materializeEvent(authDist, BASE_TS + 1)).status, 'ALREADY_MATERIALIZED');
      assert.equal(mockDb._getTotalWrites(), 0);

      // Impossible double revocation on inactive distributor
      await assert.rejects(
        () =>
          engine.materializeEvent(
            makeEvent('DistributorRevoked', { distributor: MFR_ADDR }, { blockNumber: 8 }),
            BASE_TS + 5
          ),
        InconsistentPersistedStateError
      );
      // Stale DistributorAuthorized after revocation
      await assert.rejects(
        () =>
          engine.materializeEvent(
            makeEvent('DistributorAuthorized', { distributor: MFR_ADDR }, { blockNumber: 4 }),
            BASE_TS + 1
          ),
        StaleEventError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
    });

    it('covers DefectReported when batch already exists (zero RPC calls, count increment, replay, and count corruption)', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      // Pre-create batch via MedicineRegistered
      await engine.materializeEvent(
        makeEvent(
          'MedicineRegistered',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            manufacturer: MFR_ADDR
          },
          { blockNumber: 100 }
        ),
        BASE_TS
      );
      assert.equal(rpcClient.callCount, 1);

      const defectEv = makeEvent(
        'DefectReported',
        {
          mfrBatchKey: SAMPLE_MFR_KEY,
          reporter: ADMIN_ADDR,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Packaging seam split',
          evidenceURI: 'ipfs://QmExistingBatch',
          timestamp: String(BASE_TS + 30)
        },
        { blockNumber: 105 }
      );

      const res = await engine.materializeEvent(defectEv, BASE_TS + 30);
      assert.equal(res.status, 'MATERIALIZED');
      assert.equal(rpcClient.callCount, 1); // Zero extra RPC calls when batch exists!

      const batchDoc = mockDb._getDoc(COLLECTION_BATCHES, mfrBatchDocId(SAMPLE_MFR_KEY)) as unknown as BatchDocument;
      assert.equal(batchDoc.unitCount, 1);
      assert.equal(batchDoc.defectReportCount, 1);

      // Exact replay succeeds with 0 writes
      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(defectEv, BASE_TS + 30)).status, 'ALREADY_MATERIALIZED');

      // Advance batch via global/mfr safety event, then verify historical replay of DefectReported succeeds
      await engine.materializeEvent(
        makeEvent(
          'MfrBatchQuarantined',
          {
            mfrBatchKey: SAMPLE_MFR_KEY,
            manufacturer: MFR_ADDR,
            gtin: SAMPLE_GTIN,
            batchNumber: SAMPLE_BATCH,
            reason: 'Investigating defect',
            initiator: MFR_ADDR,
            timestamp: String(BASE_TS + 40)
          },
          { blockNumber: 110 }
        ),
        BASE_TS + 40
      );
      mockDb._resetWriteCount();
      assert.equal((await engine.materializeEvent(defectEv, BASE_TS + 30)).status, 'ALREADY_MATERIALIZED');
      assert.equal(mockDb._getTotalWrites(), 0);

      // Corrupt defectReportCount to 0 -> replay rejects
      const updatedBatch = mockDb._getDoc(COLLECTION_BATCHES, mfrBatchDocId(SAMPLE_MFR_KEY))!;
      mockDb._setDoc(COLLECTION_BATCHES, mfrBatchDocId(SAMPLE_MFR_KEY), {
        ...updatedBatch,
        defectReportCount: 0
      });
      await assert.rejects(
        () => engine.materializeEvent(defectEv, BASE_TS + 30),
        InconsistentMaterializationStateError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
    });
  });

  // -----------------------------------------
  // 9. COMPLETE DEFECT REPORTED GATES 1, 4, 6, 7, 8, 9, 10, 11 TESTS
  // -----------------------------------------
  describe('9. DefectReported Fallback Gates 1, 4, 6, 7, 8, 9, 10, 11 Verification', () => {
    it('rejects DefectReported calldata fallback failures across Gates 1, 4, 6, 7, 8, 9, 10, 11 with zero writes', async () => {
      const defectEvent = makeEvent(
        'DefectReported',
        {
          mfrBatchKey: SAMPLE_MFR_KEY,
          reporter: REPORTER_ADDR,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Label defect',
          evidenceURI: 'ipfs://QmGateTest',
          timestamp: String(BASE_TS)
        },
        { blockNumber: 220, logIndex: 2 }
      );
      const valid = buildValidDefectRpcControllers(defectEvent, MFR_ADDR);

      const assertGateFails = async (controllers: MockRpcControllers, label: string) => {
        mockDb._resetWriteCount();
        const rpcClient = createMockRpcClient(mockDb, controllers);
        const engine = createStateMaterializationEngine({
          db: mockDb,
          rpcClient,
          contractAddress: CONTRACT_ADDRESS,
          chainId: CHAIN_ID
        });
        await assert.rejects(
          () => engine.materializeEvent(defectEvent, BASE_TS),
          CalldataVerificationError,
          label
        );
        assert.equal(mockDb._getTotalWrites(), 0, `${label}: zero writes required`);
      };

      // Gate 1: Missing tx
      await assertGateFails({ ...valid, getTransactionHandler: async () => null }, 'Gate 1 missing tx');
      // Gate 1: Mismatched tx.hash
      await assertGateFails(
        {
          ...valid,
          getTransactionHandler: async () => ({
            ...((await valid.getTransactionHandler!(defectEvent.transactionHash)) as object),
            hash: makeHash(9999)
          })
        },
        'Gate 1 hash mismatch'
      );

      // Gate 4: Missing receipt and mismatched receipt.hash
      await assertGateFails(
        { ...valid, getTransactionReceiptHandler: async () => null },
        'Gate 4 missing receipt'
      );
      await assertGateFails(
        {
          ...valid,
          getTransactionReceiptHandler: async () => ({
            ...((await valid.getTransactionReceiptHandler!(defectEvent.transactionHash)) as object),
            hash: makeHash(9998)
          })
        },
        'Gate 4 receipt.hash mismatch'
      );

      // Gate 6: Block number mismatch and block hash mismatch
      await assertGateFails(
        {
          ...valid,
          getTransactionReceiptHandler: async () => ({
            ...((await valid.getTransactionReceiptHandler!(defectEvent.transactionHash)) as object),
            blockNumber: 999
          })
        },
        'Gate 6 blockNumber mismatch'
      );
      await assertGateFails(
        {
          ...valid,
          getTransactionReceiptHandler: async () => ({
            ...((await valid.getTransactionReceiptHandler!(defectEvent.transactionHash)) as object),
            blockHash: makeHash(9997)
          })
        },
        'Gate 6 blockHash mismatch'
      );

      // Gate 7: Missing logIndex
      await assertGateFails(
        {
          ...valid,
          getTransactionReceiptHandler: async () => ({
            ...((await valid.getTransactionReceiptHandler!(defectEvent.transactionHash)) as object),
            logs: []
          })
        },
        'Gate 7 missing logIndex'
      );

      // Gate 8: Wrong emitting log address
      await assertGateFails(
        {
          ...valid,
          getTransactionReceiptHandler: async () => {
            const r = (await valid.getTransactionReceiptHandler!(defectEvent.transactionHash)) as {
              logs: Array<Record<string, unknown>>;
            };
            return { ...r, logs: [{ ...r.logs[0], address: DIST_ADDR }] };
          }
        },
        'Gate 8 log address mismatch'
      );

      // Gate 9: Non-DefectReported log topic0
      const otherLog = new ethers.Interface(MEDITRACE_ABI).encodeEventLog('ManufacturerAuthorized', [
        MFR_ADDR
      ]);
      await assertGateFails(
        {
          ...valid,
          getTransactionReceiptHandler: async () => {
            const r = (await valid.getTransactionReceiptHandler!(defectEvent.transactionHash)) as {
              logs: Array<Record<string, unknown>>;
            };
            return {
              ...r,
              logs: [{ ...r.logs[0], topics: otherLog.topics, data: otherLog.data }]
            };
          }
        },
        'Gate 9 wrong event topic0'
      );

      // Gate 10: Decoded log argument mismatch (reason differs)
      const mismatchedLog = MEDITRACE_STEP5_INTERFACE.encodeEventLog('DefectReported', [
        defectEvent.args.mfrBatchKey,
        defectEvent.args.reporter,
        defectEvent.args.gtin,
        defectEvent.args.batchNumber,
        'DIFFERENT_REASON',
        defectEvent.args.evidenceURI,
        BigInt(defectEvent.args.timestamp)
      ]);
      await assertGateFails(
        {
          ...valid,
          getTransactionReceiptHandler: async () => {
            const r = (await valid.getTransactionReceiptHandler!(defectEvent.transactionHash)) as {
              logs: Array<Record<string, unknown>>;
            };
            return {
              ...r,
              logs: [{ ...r.logs[0], topics: mismatchedLog.topics, data: mismatchedLog.data }]
            };
          }
        },
        'Gate 10 decoded log arg mismatch'
      );

      // Gate 11: Wrong calldata selector
      const getMedCalldata = MEDITRACE_STEP5_INTERFACE.encodeFunctionData('getMedicine', [
        SAMPLE_GTIN,
        SAMPLE_SERIAL
      ]);
      await assertGateFails(
        {
          ...valid,
          getTransactionHandler: async () => ({
            ...((await valid.getTransactionHandler!(defectEvent.transactionHash)) as object),
            data: getMedCalldata
          })
        },
        'Gate 11 wrong selector'
      );

      // Gate 11: Correct selector but mismatched reason argument
      const wrongReasonCalldata = MEDITRACE_STEP5_INTERFACE.encodeFunctionData('reportDefect', [
        MFR_ADDR,
        defectEvent.args.gtin,
        defectEvent.args.batchNumber,
        'TAMPERED_REASON',
        defectEvent.args.evidenceURI
      ]);
      await assertGateFails(
        {
          ...valid,
          getTransactionHandler: async () => ({
            ...((await valid.getTransactionHandler!(defectEvent.transactionHash)) as object),
            data: wrongReasonCalldata
          })
        },
        'Gate 11 mismatched calldata args'
      );
    });
  });

  // -----------------------------------------
  // 10. STORED DOCUMENT INVARIANTS & CORRUPTION DETECTION
  // -----------------------------------------
  describe('10. Stored-Document Cross-Field Invariants & Corrupted Docs', () => {
    it('enforces ParticipantDocument, MedicineUnitDocument, BatchDocument & Timestamp invariants', async () => {
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient: createMockRpcClient(mockDb),
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      // Missing seconds/nanoseconds in mock Timestamp must fail tightened validator
      assert.throws(
        () => validateFirestoreTimestamp({ toMillis: () => BASE_TS * 1000 }, 'createdAt'),
        CorruptedDocumentError
      );
      assert.throws(
        () =>
          validateFirestoreTimestamp(
            { seconds: BASE_TS, nanoseconds: 1_000_000_000, toMillis: () => BASE_TS * 1000 },
            'createdAt'
          ),
        CorruptedDocumentError
      );

      // Participant invariants
      await engine.materializeEvent(
        makeEvent('ManufacturerAuthorized', { manufacturer: MFR_ADDR }, { blockNumber: 5 }),
        BASE_TS
      );
      const validPart = mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR)!;
      const order10 = {
        blockNumber: 10,
        transactionIndex: 0,
        logIndex: 0,
        eventId: computeEventId(CHAIN_ID, CONTRACT_ADDRESS, makeHash(10), makeHash(20), 0)
      };

      assert.throws(
        () =>
          validateParticipantDocument(
            { ...validPart, manufacturerAuthorizedOrder: order10 }, // > lastAppliedOrder (block 5)
            MFR_ADDR
          ),
        CorruptedDocumentError
      );
      assert.throws(
        () =>
          validateParticipantDocument(
            { ...validPart, isManufacturer: true, manufacturerAuthorizedOrder: null },
            MFR_ADDR
          ),
        CorruptedDocumentError
      );

      // Engine-level Participant corruption & Timestamp corruption tests via mockDb + materializeEvent
      const distAuthForPartTest = makeEvent(
        'DistributorAuthorized',
        { distributor: MFR_ADDR },
        { blockNumber: 20 }
      );
      mockDb._setDoc(COLLECTION_PARTICIPANTS, MFR_ADDR, {
        ...validPart,
        manufacturerAuthorizedOrder: order10
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(distAuthForPartTest, BASE_TS + 5),
        CorruptedDocumentError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      mockDb._setDoc(COLLECTION_PARTICIPANTS, MFR_ADDR, {
        ...validPart,
        isManufacturer: true,
        manufacturerAuthorizedOrder: null
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(distAuthForPartTest, BASE_TS + 5),
        CorruptedDocumentError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      mockDb._setDoc(COLLECTION_PARTICIPANTS, MFR_ADDR, {
        ...validPart,
        createdAt: { toMillis: () => BASE_TS * 1000 }
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(distAuthForPartTest, BASE_TS + 5),
        CorruptedDocumentError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
      mockDb._setDoc(COLLECTION_PARTICIPANTS, MFR_ADDR, validPart);

      // MedicineUnit invariants
      await engine.materializeEvent(
        makeEvent(
          'MedicineRegistered',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            manufacturer: MFR_ADDR
          },
          { blockNumber: 100 }
        ),
        BASE_TS
      );
      const validUnit = mockDb._getDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID)!;

      assert.throws(
        () =>
          validateMedicineUnitDocument(
            { ...validUnit, status: 'Registered', dispatchedTo: DIST_ADDR },
            SAMPLE_MEDICINE_ID
          ),
        CorruptedDocumentError
      );
      assert.throws(
        () =>
          validateMedicineUnitDocument(
            { ...validUnit, isRecalled: true, recallReason: null },
            SAMPLE_MEDICINE_ID
          ),
        CorruptedDocumentError
      );
      assert.throws(
        () =>
          validateMedicineUnitDocument(
            { ...validUnit, registeredAtOrder: order10, lastAppliedOrder: validPart.lastAppliedOrder },
            SAMPLE_MEDICINE_ID
          ),
        CorruptedDocumentError
      );

      // Engine-level MedicineUnit & Timestamp corruption tests via mockDb + materializeEvent
      const unitDispatchEv = makeEvent(
        'MedicineDispatched',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          manufacturer: MFR_ADDR,
          distributor: DIST_ADDR
        },
        { blockNumber: 110 }
      );
      mockDb._setDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID, {
        ...validUnit,
        status: 'Registered',
        dispatchedTo: DIST_ADDR
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(unitDispatchEv, BASE_TS + 10),
        CorruptedDocumentError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      mockDb._setDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID, {
        ...validUnit,
        isRecalled: true,
        recallReason: null
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(unitDispatchEv, BASE_TS + 10),
        CorruptedDocumentError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      mockDb._setDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID, {
        ...validUnit,
        registeredAtOrder: order10,
        lastAppliedOrder: validPart.lastAppliedOrder
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(unitDispatchEv, BASE_TS + 10),
        CorruptedDocumentError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      mockDb._setDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID, {
        ...validUnit,
        registeredAt: {
          seconds: BASE_TS,
          nanoseconds: 1_000_000_000,
          toMillis: () => BASE_TS * 1000
        }
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(unitDispatchEv, BASE_TS + 10),
        CorruptedDocumentError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
      mockDb._setDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID, validUnit);

      // Batch invariants
      const mfrDocId = mfrBatchDocId(SAMPLE_MFR_KEY);
      const validBatch = mockDb._getDoc(COLLECTION_BATCHES, mfrDocId)!;
      assert.throws(
        () =>
          validateBatchDocument(
            { ...validBatch, isRecalled: true, recallReason: 'recalled', safetyStatus: 'NORMAL' },
            SAMPLE_MFR_KEY
          ),
        CorruptedDocumentError
      );
      assert.throws(
        () =>
          validateBatchDocument(
            { ...validBatch, isQuarantined: true, quarantineReason: null, safetyStatus: 'QUARANTINED' },
            SAMPLE_MFR_KEY
          ),
        CorruptedDocumentError
      );

      // Engine-level Batch & Timestamp corruption tests via mockDb + materializeEvent
      const mfrQuarBatchTest = makeEvent(
        'MfrBatchQuarantined',
        {
          mfrBatchKey: SAMPLE_MFR_KEY,
          manufacturer: MFR_ADDR,
          gtin: SAMPLE_GTIN,
          batchNumber: SAMPLE_BATCH,
          reason: 'Batch check',
          initiator: MFR_ADDR,
          timestamp: String(BASE_TS + 20)
        },
        { blockNumber: 120 }
      );
      mockDb._setDoc(COLLECTION_BATCHES, mfrDocId, {
        ...validBatch,
        isRecalled: true,
        recallReason: 'recalled',
        safetyStatus: 'NORMAL'
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(mfrQuarBatchTest, BASE_TS + 20),
        CorruptedDocumentError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      mockDb._setDoc(COLLECTION_BATCHES, mfrDocId, {
        ...validBatch,
        isQuarantined: true,
        quarantineReason: null,
        safetyStatus: 'QUARANTINED'
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(mfrQuarBatchTest, BASE_TS + 20),
        CorruptedDocumentError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      mockDb._setDoc(COLLECTION_BATCHES, mfrDocId, {
        ...validBatch,
        updatedAt: { toMillis: () => BASE_TS * 1000 }
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(mfrQuarBatchTest, BASE_TS + 20),
        CorruptedDocumentError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
      mockDb._setDoc(COLLECTION_BATCHES, mfrDocId, validBatch);

      // Corrupted TransferAuthorization Outcome C (doc.appliedOrder > receipt.appliedOrder)
      const authEv = makeEvent(
        'TransferAuthorizationUsed',
        { manufacturer: MFR_ADDR, distributor: DIST_ADDR, nonce: '777' },
        { blockNumber: 200 }
      );
      await engine.materializeEvent(authEv, BASE_TS);
      const authKey = transferAuthorizationDocId(MFR_ADDR, '777');
      const storedAuth = mockDb._getDoc(COLLECTION_TRANSFER_AUTHORIZATIONS, authKey)!;
      const laterId = computeEventId(CHAIN_ID, CONTRACT_ADDRESS, makeHash(800), makeHash(900), 0);
      mockDb._setDoc(COLLECTION_TRANSFER_AUTHORIZATIONS, authKey, {
        ...storedAuth,
        appliedOrder: { blockNumber: 500, transactionIndex: 0, logIndex: 0, eventId: laterId }
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(authEv, BASE_TS),
        InconsistentMaterializationStateError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
    });
  });

  // -----------------------------------------
  // 11. RECEIPT INTEGRITY, ENGINE GUARDS & PRE-FETCH REPLAY ORDERING
  // -----------------------------------------
  describe('11. Receipt Extra-Keys, Engine Bounds & Pre-Fetch Replay Integrity', () => {
    it('rejects extra auditPayload keys, checks receipt before missing unit on registration replay, and validates engine inputs', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const regEv = makeEvent(
        'MedicineRegistered',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          gtin: SAMPLE_GTIN,
          serialNumber: SAMPLE_SERIAL,
          manufacturer: MFR_ADDR
        },
        { blockNumber: 100 }
      );
      await engine.materializeEvent(regEv, BASE_TS);

      const storedReceipt = mockDb._getDoc(COLLECTION_MATERIALIZED_EVENT_RECEIPTS, regEv.eventId)!;

      // Extra key in auditPayload must trigger MaterializationReceiptIntegrityError even if unitSnap missing
      mockDb._deleteDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID);
      mockDb._setDoc(COLLECTION_MATERIALIZED_EVENT_RECEIPTS, regEv.eventId, {
        ...storedReceipt,
        auditPayload: {
          ...(storedReceipt.auditPayload as object),
          unexpectedField: 'tamper'
        }
      });
      mockDb._resetWriteCount();
      await assert.rejects(
        () => engine.materializeEvent(regEv, BASE_TS),
        MaterializationReceiptIntegrityError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      // Invalid blockTimestampSeconds
      await assert.rejects(() => engine.materializeEvent(regEv, -1), InvalidTimestampError);
      await assert.rejects(() => engine.materializeEvent(regEv, 1.5), InvalidTimestampError);

      // Wrong chainId / contractAddress on DecodedEvent
      const wrongChainEv = { ...regEv, chainId: 1 };
      await assert.rejects(() => engine.materializeEvent(wrongChainEv, BASE_TS), MaterializationError);
      const wrongContractEv = { ...regEv, contractAddress: MFR_ADDR };
      await assert.rejects(() => engine.materializeEvent(wrongContractEv, BASE_TS), MaterializationError);
      assert.equal(mockDb._getTotalWrites(), 0);
    });
  });

  // -----------------------------------------
  // 12. SAFETY RESOLVER PRECEDENCE & COMPLETENESS
  // -----------------------------------------
  describe('12. Safety Precedence Hierarchy & Fail-Closed Completeness', () => {
    it('enforces unit recall > global recall, mfr quarantine > global quarantine, and missing batch failure', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      await engine.materializeEvent(
        makeEvent(
          'MedicineRegistered',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            manufacturer: MFR_ADDR
          },
          { blockNumber: 100 }
        ),
        BASE_TS
      );
      await engine.materializeEvent(
        makeEvent(
          'MedicineRecalled',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            reason: 'Unit recall reason',
            initiator: ADMIN_ADDR,
            timestamp: String(BASE_TS + 10)
          },
          { blockNumber: 101 }
        ),
        BASE_TS + 10
      );
      await engine.materializeEvent(
        makeEvent(
          'GlobalBatchRecalled',
          {
            globalBatchKey: SAMPLE_GLOBAL_KEY,
            gtin: SAMPLE_GTIN,
            batchNumber: SAMPLE_BATCH,
            reason: 'Global recall reason',
            initiator: ADMIN_ADDR,
            timestamp: String(BASE_TS + 20)
          },
          { blockNumber: 102 }
        ),
        BASE_TS + 20
      );

      const unit = mockDb._getDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID) as unknown as MedicineUnitDocument;
      const mfrBatch = mockDb._getDoc(COLLECTION_BATCHES, mfrBatchDocId(SAMPLE_MFR_KEY)) as unknown as BatchDocument;
      const globalBatch = mockDb._getDoc(COLLECTION_BATCHES, globalBatchDocId(SAMPLE_GLOBAL_KEY)) as unknown as BatchDocument;

      // Unit recall beats global recall
      const unitVsGlobal = computeEffectiveSafetyStatus(unit, mfrBatch, globalBatch, BASE_TS + 30);
      assert.equal(unitVsGlobal.status, 'RECALLED');
      assert.equal(unitVsGlobal.reason, 'Unit recall reason');

      // MFR quarantine beats global quarantine on unrestricted unit
      const cleanUnit: MedicineUnitDocument = {
        ...unit,
        isRecalled: false,
        recallReason: null,
        recalledBy: null,
        recalledAt: null
      };
      const quarMfrBatch: BatchDocument = {
        ...mfrBatch,
        isQuarantined: true,
        quarantineReason: 'MFR quarantine reason',
        safetyStatus: 'QUARANTINED'
      };
      const quarGlobalBatch: BatchDocument = {
        ...globalBatch,
        isRecalled: false,
        recallReason: null,
        isQuarantined: true,
        quarantineReason: 'Global quarantine reason',
        safetyStatus: 'QUARANTINED'
      };
      const mfrVsGlobalQ = computeEffectiveSafetyStatus(cleanUnit, quarMfrBatch, quarGlobalBatch, BASE_TS + 30);
      assert.equal(mfrVsGlobalQ.status, 'QUARANTINED');
      assert.equal(mfrVsGlobalQ.reason, 'MFR quarantine reason');

      const cleanGlobalBatch: BatchDocument = {
        ...globalBatch,
        isRecalled: false,
        recallReason: null,
        isQuarantined: false,
        quarantineReason: null,
        safetyStatus: 'NORMAL'
      };

      // Fail-closed when required batch doc missing on unrestricted unit & batch
      assert.throws(
        () => computeEffectiveSafetyStatus(cleanUnit, null, cleanGlobalBatch, BASE_TS + 30),
        EntityNotFoundError
      );
      assert.throws(
        () => computeEffectiveSafetyStatus(cleanUnit, mfrBatch, null, BASE_TS + 30),
        EntityNotFoundError
      );
    });
  });

  // -----------------------------------------
  // 13. RPC RETRY CLASSIFICATION & READ-AFTER-WRITE PROTECTION
  // -----------------------------------------
  describe('13. RPC Retry Classification & Transaction Read-Before-Write Guard', () => {
    it('preserves retryable RpcError subclasses vs permanent verification failures', async () => {
      const rateLimitErr = Object.assign(
        new Error('429 Too Many Requests at https://user:pw@rpc.example/v2/secret1234567890123'),
        { status: 429 }
      );
      const rpcRateLimit = createMockRpcClient(mockDb, {
        getMedicineHandler: async () => {
          throw rateLimitErr;
        }
      });

      const engineRateLimit = createStateMaterializationEngine({
        db: mockDb,
        rpcClient: rpcRateLimit,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const regEv = makeEvent('MedicineRegistered', {
        medicineId: SAMPLE_MEDICINE_ID,
        gtin: SAMPLE_GTIN,
        serialNumber: SAMPLE_SERIAL,
        manufacturer: MFR_ADDR
      });

      // End-to-end raw HTTP 429 through executeRpcWithRetry -> rpcFallback -> engine
      mockDb._resetWriteCount();
      try {
        await engineRateLimit.materializeEvent(regEv, BASE_TS);
        assert.fail('Expected RpcRateLimitError');
      } catch (err) {
        assert.ok(err instanceof RpcRateLimitError);
        assert.equal(err.kind, 'RATE_LIMIT');
        assert.equal(classifyRpcError(err), 'RATE_LIMIT');
        assert.equal(rpcRateLimit.callCount, 4); // 1 initial attempt + 3 default retries
        assert.ok(!err.message.includes('user:pw'));
        assert.ok(!err.message.includes('secret1234567890123'));
        assert.ok(!err.message.includes('pw@'));
        assert.ok(!err.message.includes('https://user:pw@rpc.example'));
        const serialized = JSON.stringify(err);
        assert.ok(!serialized.includes('user:pw'));
        assert.ok(!serialized.includes('secret1234567890123'));
        const causeDesc = Object.getOwnPropertyDescriptor(err, 'cause');
        assert.equal(causeDesc?.enumerable, false);
        assert.equal(causeDesc?.value, rateLimitErr);
      }
      assert.equal(mockDb._getTotalWrites(), 0);

      // End-to-end raw HTTP 401 fast-fail through executeRpcWithRetry -> rpcFallback -> engine
      const rawAuthErr = Object.assign(
        new Error('401 Unauthorized from https://alice:authSecret99@rpc.example/v2/apiKeySecret1234567'),
        { status: 401 }
      );
      const rpcRawAuth = createMockRpcClient(mockDb, {
        getMedicineHandler: async () => {
          throw rawAuthErr;
        }
      });
      const rawAuthEngine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient: rpcRawAuth,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });
      mockDb._resetWriteCount();
      try {
        await rawAuthEngine.materializeEvent(regEv, BASE_TS);
        assert.fail('Expected RpcAuthError');
      } catch (err) {
        assert.ok(err instanceof RpcAuthError);
        assert.equal(err.kind, 'AUTH_ERROR');
        assert.equal(classifyRpcError(err), 'AUTH_ERROR');
        assert.equal(rpcRawAuth.callCount, 1); // immediate fast-fail without retry sleeps
        assert.ok(!err.message.includes('alice:authSecret99'));
        assert.ok(!err.message.includes('authSecret99'));
        assert.ok(!err.message.includes('apiKeySecret1234567'));
        const serialized = JSON.stringify(err);
        assert.ok(!serialized.includes('alice:authSecret99'));
        assert.ok(!serialized.includes('apiKeySecret1234567'));
        const causeDesc = Object.getOwnPropertyDescriptor(err, 'cause');
        assert.equal(causeDesc?.enumerable, false);
        assert.equal(causeDesc?.value, rawAuthErr);
      }
      assert.equal(mockDb._getTotalWrites(), 0);

      // Raw HTTP 429 on DefectReported calldata fallback must propagate RpcRateLimitError, not CalldataVerificationError
      const defectEv = makeEvent('DefectReported', {
        mfrBatchKey: SAMPLE_MFR_KEY,
        reporter: REPORTER_ADDR,
        gtin: SAMPLE_GTIN,
        batchNumber: SAMPLE_BATCH,
        reason: 'Rate limited test',
        evidenceURI: '',
        timestamp: String(BASE_TS)
      });
      const defectRaw429Err = Object.assign(
        new Error('429 Rate limit exceeded at https://svc:defectSecret@rpc.example/v2/defectApiKey987654321'),
        { status: 429 }
      );
      const defectRateLimitClient = createMockRpcClient(mockDb, {
        getTransactionHandler: async () => {
          throw defectRaw429Err;
        }
      });
      const defectEngine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient: defectRateLimitClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });
      mockDb._resetWriteCount();
      try {
        await defectEngine.materializeEvent(defectEv, BASE_TS);
        assert.fail('Expected RpcRateLimitError');
      } catch (err) {
        assert.ok(err instanceof RpcRateLimitError);
        assert.equal(err.kind, 'RATE_LIMIT');
        assert.equal(classifyRpcError(err), 'RATE_LIMIT');
        assert.equal(defectRateLimitClient.callCount, 4); // 1 initial attempt + 3 default retries
        assert.ok(!err.message.includes('defectSecret'));
        assert.ok(!err.message.includes('defectApiKey987654321'));
        assert.ok(!JSON.stringify(err).includes('defectSecret'));
        assert.equal(Object.getOwnPropertyDescriptor(err, 'cause')?.enumerable, false);
        assert.equal(Object.getOwnPropertyDescriptor(err, 'cause')?.value, defectRaw429Err);
      }
      assert.equal(mockDb._getTotalWrites(), 0);

      // Permanent verification failure sets isRetryable === false and wraps sanitized cause
      const permanentDefectClient = createMockRpcClient(mockDb, {
        getTransactionHandler: async () => null
      });
      const permanentEngine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient: permanentDefectClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });
      mockDb._resetWriteCount();
      try {
        await permanentEngine.materializeEvent(defectEv, BASE_TS);
        assert.fail('Expected CalldataVerificationError');
      } catch (err) {
        assert.ok(err instanceof CalldataVerificationError);
        assert.equal(err.isRetryable, false);
      }
      assert.equal(mockDb._getTotalWrites(), 0);
    });

    it('detects read-after-write violations in mock transaction guard and verifies zero violations across operations', async () => {
      await assert.rejects(
        () =>
          mockDb.runTransaction(async (tx) => {
            tx.set(mockDb.collection(COLLECTION_PARTICIPANTS).doc(MFR_ADDR) as any, { test: true });
            await tx.get(mockDb.collection(COLLECTION_PARTICIPANTS).doc(MFR_ADDR) as any);
          }),
        /READ_AFTER_WRITE_VIOLATION/
      );

      // Run a full materialization sequence and verify every transaction obeyed read-before-write
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });
      await engine.materializeEvent(
        makeEvent('ManufacturerAuthorized', { manufacturer: MFR_ADDR }, { blockNumber: 1 }),
        BASE_TS
      );
      await engine.materializeEvent(
        makeEvent(
          'MedicineRegistered',
          {
            medicineId: SAMPLE_MEDICINE_ID,
            gtin: SAMPLE_GTIN,
            serialNumber: SAMPLE_SERIAL,
            manufacturer: MFR_ADDR
          },
          { blockNumber: 2 }
        ),
        BASE_TS
      );
      const allMetrics = mockDb._getAllTxMetrics();
      assert.ok(allMetrics.some((m) => m.readAfterWriteViolation === true)); // from the negative self-test
      const engineMetrics = allMetrics.slice(1);
      assert.ok(engineMetrics.length >= 2);
      for (const m of engineMetrics) {
        assert.equal(m.readAfterWriteViolation, false);
      }
    });
  });

  // -----------------------------------------
  // 14. ATOMIC LEASE FENCING & EXPIRATION TESTS (STEP 5)
  // -----------------------------------------
  describe('14. Atomic Lease Fencing & Expiration Boundaries (Step 5)', () => {
    it('commits fenced materializeEvent when lease is active and rejects expired lease without takeover', async () => {
      const rpcClient = createMockRpcClient(mockDb);
      const engine = createStateMaterializationEngine({
        db: mockDb,
        rpcClient,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });

      const checkpointId = computeCheckpointId(CHAIN_ID, CONTRACT_ADDRESS);
      let nowMs = BASE_TS * 1000;
      const leaseExpiresAt = Timestamp.fromMillis(nowMs + 60_000);

      mockDb._setDoc(COLLECTION_INDEXER_CHECKPOINTS, checkpointId, {
        chainId: CHAIN_ID,
        contractAddress: CONTRACT_ADDRESS,
        lastIndexedBlock: 99,
        lastIndexedBlockHash: makeHash(99),
        lastFinalizedBlock: 100,
        checkpointTimestamp: Timestamp.fromMillis(BASE_TS * 1000),
        status: 'INGESTING',
        activeRecoveryJobId: null,
        consecutiveRpcErrors: 0,
        version: 3,
        updatedAt: Timestamp.fromMillis(nowMs),
        hasIndexedBlocks: true,
        coldStartBlock: null,
        leaseOwnerId: 'worker-a',
        leaseExpiresAt
      });

      const fencing: LeaseFencingToken = {
        checkpointId,
        expectedVersion: 3,
        leaseOwnerId: 'worker-a',
        safetyMarginMs: 10_000,
        nowMs: () => nowMs
      };

      // Active valid lease materializes Participant + MedicineRegistered with +1 read and 0 readAfterWriteViolation
      const authEv = makeEvent('ManufacturerAuthorized', { manufacturer: MFR_ADDR }, { blockNumber: 98 });
      const authRes = await engine.materializeEvent(authEv, BASE_TS, { leaseFencing: fencing });
      assert.equal(authRes.status, 'MATERIALIZED');
      assert.equal(mockDb._getLastTxMetrics()!.readAfterWriteViolation, false);
      assert.equal(mockDb._getLastTxMetrics()!.reads, 3);
      assert.equal(mockDb._getLastTxMetrics()!.writes, 2);

      // Expired lease WITHOUT takeover (version stays 3, owner stays worker-a): advance inside guard band & past T_exp
      nowMs = BASE_TS * 1000 + 50_000;
      const regEv = makeEvent(
        'MedicineRegistered',
        {
          medicineId: SAMPLE_MEDICINE_ID,
          gtin: SAMPLE_GTIN,
          serialNumber: SAMPLE_SERIAL,
          manufacturer: MFR_ADDR
        },
        { blockNumber: 100 }
      );
      mockDb._resetWriteCount();
      try {
        await engine.materializeEvent(regEv, BASE_TS, { leaseFencing: fencing });
        assert.fail('Expected StaleLeaseFencingError');
      } catch (err) {
        assert.ok(err instanceof StaleLeaseFencingError);
        assert.equal(err.isRetryable, false);
      }
      assert.equal(mockDb._getTotalWrites(), 0);
      assert.equal(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, SAMPLE_MEDICINE_ID), undefined);

      // Strictly past T_exp (still no takeover) -> also rejects with 0 writes
      nowMs = BASE_TS * 1000 + 65_000;
      const distAuthEv = makeEvent('DistributorAuthorized', { distributor: DIST_ADDR }, { blockNumber: 101 });
      await assert.rejects(
        () => engine.materializeEvent(distAuthEv, BASE_TS, { leaseFencing: fencing }),
        StaleLeaseFencingError
      );
      assert.equal(mockDb._getTotalWrites(), 0);
      assert.equal(mockDb._getDoc(COLLECTION_PARTICIPANTS, DIST_ADDR), undefined);

      // Worker B takeover (version bumped 3 -> 4, leaseOwnerId = worker-b) rejects Worker A even with fresh clock
      nowMs = BASE_TS * 1000;
      mockDb._setDoc(COLLECTION_INDEXER_CHECKPOINTS, checkpointId, {
        ...mockDb._getDoc(COLLECTION_INDEXER_CHECKPOINTS, checkpointId)!,
        version: 4,
        leaseOwnerId: 'worker-b'
      });
      await assert.rejects(
        () => engine.materializeEvent(distAuthEv, BASE_TS, { leaseFencing: fencing }),
        StaleLeaseFencingError
      );
      assert.equal(mockDb._getTotalWrites(), 0);

      // Non-fenced 2-arg caller preserves exact original 4 reads / 4 writes behavior
      const regRes = await engine.materializeEvent(regEv, BASE_TS);
      assert.equal(regRes.status, 'MATERIALIZED');
      assert.equal(mockDb._getLastTxMetrics()!.reads, 4);
      assert.equal(mockDb._getLastTxMetrics()!.writes, 4);
      assert.equal(mockDb._getLastTxMetrics()!.readAfterWriteViolation, false);
    });

    it('enforces synchronous pre-write check on stalled tx and aborts retry after takeover', async () => {
      const store = new Map<string, Map<string, Record<string, unknown>>>();
      const getCol = (n: string) => {
        if (!store.has(n)) store.set(n, new Map());
        return store.get(n)!;
      };

      const checkpointId = computeCheckpointId(CHAIN_ID, CONTRACT_ADDRESS);
      let nowMs = BASE_TS * 1000;
      let advanceOnParticipantRead = false;
      let forceRetryOnce = false;
      let mutateOnRetry: (() => void) | null = null;
      let totalCommittedWrites = 0;

      const retryMockDb = {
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
                if (advanceOnParticipantRead && ref.colName === COLLECTION_PARTICIPANTS) {
                  // Delay right after checkpoint read before tx.set executes
                  nowMs = BASE_TS * 1000 + 55_000;
                }
                const data = getCol(ref.colName).get(ref.id);
                return {
                  exists: data !== undefined,
                  readTime: Timestamp.fromMillis(BASE_TS * 1000),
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
              if (mutateOnRetry) {
                mutateOnRetry();
                mutateOnRetry = null;
              }
              continue;
            }
            for (const w of staged) w();
            totalCommittedWrites += staged.length;
            return res;
          }
          throw new Error('Exhausted retries');
        }
      } as unknown as FirebaseFirestore.Firestore;

      getCol(COLLECTION_INDEXER_CHECKPOINTS).set(checkpointId, {
        chainId: CHAIN_ID,
        contractAddress: CONTRACT_ADDRESS,
        lastIndexedBlock: 10,
        lastIndexedBlockHash: makeHash(10),
        lastFinalizedBlock: 10,
        checkpointTimestamp: Timestamp.fromMillis(BASE_TS * 1000),
        status: 'INGESTING',
        activeRecoveryJobId: null,
        consecutiveRpcErrors: 0,
        version: 1,
        updatedAt: Timestamp.fromMillis(nowMs),
        leaseOwnerId: 'worker-a',
        leaseExpiresAt: Timestamp.fromMillis(nowMs + 60_000)
      });

      const engine = createStateMaterializationEngine({
        db: retryMockDb,
        contractAddress: CONTRACT_ADDRESS,
        chainId: CHAIN_ID
      });
      const fencing: LeaseFencingToken = {
        checkpointId,
        expectedVersion: 1,
        leaseOwnerId: 'worker-a',
        safetyMarginMs: 10_000,
        nowMs: () => nowMs
      };

      const authEv = makeEvent('ManufacturerAuthorized', { manufacturer: MFR_ADDR }, { blockNumber: 11 });

      // 1. Stall between checkpoint read and tx.set -> pre-write guard rejects with 0 committed writes
      advanceOnParticipantRead = true;
      await assert.rejects(
        () => engine.materializeEvent(authEv, BASE_TS, { leaseFencing: fencing }),
        StaleLeaseFencingError
      );
      assert.equal(totalCommittedWrites, 0);
      assert.equal(getCol(COLLECTION_PARTICIPANTS).size, 0);
      advanceOnParticipantRead = false;

      // 2. Conflict retry after Worker B takeover -> attempt 2 rejects with StaleLeaseFencingError, 0 writes
      nowMs = BASE_TS * 1000;
      forceRetryOnce = true;
      mutateOnRetry = () => {
        const cur = getCol(COLLECTION_INDEXER_CHECKPOINTS).get(checkpointId)!;
        getCol(COLLECTION_INDEXER_CHECKPOINTS).set(checkpointId, {
          ...cur,
          version: 2,
          leaseOwnerId: 'worker-b'
        });
      };
      await assert.rejects(
        () => engine.materializeEvent(authEv, BASE_TS, { leaseFencing: fencing }),
        StaleLeaseFencingError
      );
      assert.equal(totalCommittedWrites, 0);
      assert.equal(getCol(COLLECTION_PARTICIPANTS).size, 0);
    });
  });
});
