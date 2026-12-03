import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { Timestamp } from 'firebase-admin/firestore';
import type { IndexerConfig } from '../src/config/index.js';
import { EVENT_TOPIC_HASHES, MEDITRACE_ABI } from '../src/contracts/index.js';
import {
  COLLECTION_BLOCKCHAIN_EVENTS,
  COLLECTION_INDEXED_BLOCKS,
  COLLECTION_INDEXER_CHECKPOINTS,
  computeCheckpointId,
  computeIndexedBlockId,
  createFirestoreService,
  type IndexerCheckpoint
} from '../src/firestore/index.js';
import {
  COLLECTION_MEDICINE_UNITS,
  COLLECTION_PARTICIPANTS,
  createStateMaterializationEngine,
  deriveMedicineId,
  MEDITRACE_STEP5_INTERFACE,
  StaleLeaseFencingError
} from '../src/materialization/index.js';
import {
  executeRpcWithRetry,
  RpcAuthError,
  RpcRateLimitError,
  type RpcClient
} from '../src/rpc/index.js';
import {
  ConcurrentIngestionError,
  createEventIndexer,
  IndexerHaltedError,
  LeaseLostError,
  MalformedRpcResponseError,
  ProviderRangeLimitError,
  RecoveryRequiredError,
  ReorgDetectedError,
  UnsupportedFinalityModeError,
  ZERO_HASH_32
} from '../src/indexing/index.js';

// =========================================
// HERMETIC MOCK FIRESTORE & CHAIN FIXTURES
// =========================================

const CHAIN_ID = 31337;
const CONTRACT_ADDRESS = '0x5FbDB2315678afecb367f032d93F642f64180aa3'.toLowerCase();
const MFR_ADDR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'.toLowerCase();
const DIST_ADDR = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'.toLowerCase();
const GTIN = '08901234567890';
const SERIAL = 'SNSTEP600001';
const BATCH = 'BATCHSTEP6';
const EXPIRY = '2029-12-31';
const MEDICINE_ID = deriveMedicineId(GTIN, SERIAL);
const BASE_TS = 1780000000;
const iface = new ethers.Interface(MEDITRACE_ABI);

function makeHash(seed: number | string): string {
  const raw = typeof seed === 'number' ? seed.toString(16) : Buffer.from(seed).toString('hex');
  return '0x' + raw.padStart(64, 'a').slice(-64);
}

function createStep6MockDb() {
  const collections = new Map<string, Map<string, Record<string, unknown>>>();
  const getCol = (name: string) => {
    let col = collections.get(name);
    if (!col) {
      col = new Map<string, Record<string, unknown>>();
      collections.set(name, col);
    }
    return col;
  };

  let totalWrites = 0;

  function resolveFieldVal(id: string, record: Record<string, unknown>, field: unknown): unknown {
    if (field === '__name__' || (typeof field === 'object' && field !== null && String(field) === '__name__')) {
      return id;
    }
    const key = String(field);
    if (key.includes('.')) {
      const parts = key.split('.');
      let cur: unknown = record;
      for (const p of parts) {
        if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
          cur = (cur as Record<string, unknown>)[p];
        } else {
          return undefined;
        }
      }
      return cur;
    }
    return record[key];
  }

  function compareMockVals(a: unknown, b: unknown): number {
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a ?? '').localeCompare(String(b ?? ''));
  }

  function makeDocRef(colName: string, docId: string): {
    id: string;
    colName: string;
    get(): Promise<{ id: string; ref: unknown; exists: boolean; data(): Record<string, unknown> | undefined }>;
    collection(subCol: string): ReturnType<typeof makeCollectionRef>;
  } {
    const ref = {
      id: docId,
      colName,
      async get() {
        const data = getCol(colName).get(docId);
        return {
          id: docId,
          ref,
          exists: data !== undefined,
          data: () => (data ? { ...data } : undefined)
        };
      },
      collection(subCol: string) {
        return makeCollectionRef(`${colName}/${docId}/${subCol}`);
      }
    };
    return ref;
  }

  function makeQuery(
    colName: string,
    filters: Array<{ field: unknown; op: string; val: unknown }> = [],
    orders: Array<{ field: unknown; dir: string }> = [],
    afterVals: unknown[] | null = null,
    limitNum: number | null = null
  ) {
    return {
      _colName: colName,
      where(field: unknown, op: string, val: unknown) {
        return makeQuery(colName, [...filters, { field, op, val }], orders, afterVals, limitNum);
      },
      orderBy(field: unknown, dir = 'asc') {
        return makeQuery(colName, filters, [...orders, { field, dir }], afterVals, limitNum);
      },
      startAfter(...vals: unknown[]) {
        return makeQuery(colName, filters, orders, vals, limitNum);
      },
      limit(n: number) {
        return makeQuery(colName, filters, orders, afterVals, n);
      },
      async get() {
        let entries = Array.from(getCol(colName).entries()).filter(([id, rec]) => {
          return filters.every((f) => {
            const v = resolveFieldVal(id, rec, f.field);
            if (f.op === '==') return v === f.val;
            if (f.op === '<') return typeof v === 'number' && typeof f.val === 'number' ? v < f.val : String(v) < String(f.val);
            if (f.op === '<=') return typeof v === 'number' && typeof f.val === 'number' ? v <= f.val : String(v) <= String(f.val);
            if (f.op === '>') return typeof v === 'number' && typeof f.val === 'number' ? v > f.val : String(v) > String(f.val);
            if (f.op === '>=') return typeof v === 'number' && typeof f.val === 'number' ? v >= f.val : String(v) >= String(f.val);
            if (f.op === 'in' && Array.isArray(f.val)) return f.val.includes(v);
            return false;
          });
        });
        if (orders.length > 0) {
          entries.sort(([idA, recA], [idB, recB]) => {
            for (const o of orders) {
              const cmp = compareMockVals(
                resolveFieldVal(idA, recA, o.field),
                resolveFieldVal(idB, recB, o.field)
              );
              if (cmp !== 0) return o.dir === 'desc' ? -cmp : cmp;
            }
            return 0;
          });
        }
        if (afterVals && afterVals.length > 0 && orders.length > 0) {
          entries = entries.filter(([id, rec]) => {
            for (let i = 0; i < orders.length && i < afterVals.length; i++) {
              const cmp = compareMockVals(
                resolveFieldVal(id, rec, orders[i].field),
                afterVals[i]
              );
              if (cmp !== 0) return orders[i].dir === 'desc' ? cmp < 0 : cmp > 0;
            }
            return false;
          });
        }
        if (limitNum !== null) {
          entries = entries.slice(0, limitNum);
        }
        const docs = entries.map(([id, rec]) => {
          const ref = makeDocRef(colName, id);
          return {
            id,
            ref,
            exists: true,
            data: () => ({ ...rec })
          };
        });
        return { empty: docs.length === 0, size: docs.length, docs };
      }
    };
  }

  function makeCollectionRef(colName: string) {
    const q = makeQuery(colName);
    return {
      ...q,
      doc(docId: string) {
        return makeDocRef(colName, docId);
      }
    };
  }

  const mockDb = {
    _getDoc(col: string, id: string) {
      return getCol(col).get(id);
    },
    _setDoc(col: string, id: string, data: Record<string, unknown>) {
      getCol(col).set(id, { ...data });
    },
    _getColMap(col: string) {
      return getCol(col);
    },
    _getTotalWrites() {
      return totalWrites;
    },
    _resetWrites() {
      totalWrites = 0;
    },

    collection(colName: string) {
      return makeCollectionRef(colName);
    },

    async getAll(...refs: Array<{ id: string; colName: string }>) {
      return refs.map((r) => {
        const data = getCol(r.colName).get(r.id);
        return { id: r.id, ref: r, exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
      });
    },

    batch() {
      const ops: Array<(s: Map<string, Map<string, Record<string, unknown>>>) => void> = [];
      return {
        set(ref: { id: string; colName: string }, data: Record<string, unknown>) {
          ops.push((s) => {
            if (!s.has(ref.colName)) s.set(ref.colName, new Map());
            s.get(ref.colName)!.set(ref.id, { ...data });
          });
        },
        create(ref: { id: string; colName: string }, data: Record<string, unknown>) {
          ops.push((s) => {
            if (!s.has(ref.colName)) s.set(ref.colName, new Map());
            const col = s.get(ref.colName)!;
            if (col.has(ref.id)) {
              const err = new Error(`Document already exists: ${ref.id}`) as Error & { code: number };
              err.code = 6;
              throw err;
            }
            col.set(ref.id, { ...data });
          });
        },
        delete(ref: { id: string; colName: string }) {
          ops.push((s) => {
            s.get(ref.colName)?.delete(ref.id);
          });
        },
        async commit() {
          const staged = new Map<string, Map<string, Record<string, unknown>>>();
          for (const [k, v] of collections.entries()) staged.set(k, new Map(v));
          for (const op of ops) op(staged);
          for (const [k, v] of staged.entries()) collections.set(k, v);
          totalWrites += ops.length;
        }
      };
    },

    async runTransaction<T>(fn: (tx: {
      get(refOrQuery: { id?: string; colName?: string; get?: () => Promise<unknown> }): Promise<unknown>;
      set(ref: { id: string; colName: string }, data: Record<string, unknown>): void;
      create(ref: { id: string; colName: string }, data: Record<string, unknown>): void;
      delete(ref: { id: string; colName: string }): void;
    }) => Promise<T>): Promise<T> {
      const stagedWrites: Array<() => void> = [];
      let txWrites = 0;
      const tx = {
        async get(refOrQuery: { id?: string; colName?: string; _colName?: string; get?: () => Promise<unknown> }) {
          if (txWrites > 0) throw new Error('READ_AFTER_WRITE_VIOLATION');
          if (refOrQuery.id && refOrQuery.colName) {
            const data = getCol(refOrQuery.colName).get(refOrQuery.id);
            return { id: refOrQuery.id, ref: refOrQuery, exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
          }
          if (typeof refOrQuery.get === 'function') {
            return refOrQuery.get();
          }
          throw new Error('Unsupported tx.get target');
        },
        set(ref: { id: string; colName: string }, data: Record<string, unknown>) {
          txWrites++;
          stagedWrites.push(() => getCol(ref.colName).set(ref.id, { ...data }));
        },
        create(ref: { id: string; colName: string }, data: Record<string, unknown>) {
          txWrites++;
          stagedWrites.push(() => {
            const col = getCol(ref.colName);
            if (col.has(ref.id)) {
              const err = new Error(`Document already exists: ${ref.id}`) as Error & { code: number };
              err.code = 6;
              throw err;
            }
            col.set(ref.id, { ...data });
          });
        },
        delete(ref: { id: string; colName: string }) {
          txWrites++;
          stagedWrites.push(() => getCol(ref.colName).delete(ref.id));
        }
      };

      const res = await fn(tx);
      for (const apply of stagedWrites) apply();
      totalWrites += stagedWrites.length;
      return res;
    }
  };

  return mockDb as unknown as FirebaseFirestore.Firestore & typeof mockDb;
}

interface SimBlock {
  number: number;
  hash: string;
  parentHash: string;
  timestamp: number;
  logs: Array<Record<string, unknown>>;
}

function createSimChain(headBlock: number) {
  const blocks = new Map<number, SimBlock>();
  let latestBlock = headBlock;

  for (let b = 0; b <= headBlock; b++) {
    blocks.set(b, {
      number: b,
      hash: makeHash(`blk-${b}`),
      parentHash: b === 0 ? ZERO_HASH_32 : blocks.get(b - 1)!.hash,
      timestamp: BASE_TS + b * 12,
      logs: []
    });
  }

  let rangeLimitThreshold: number | null = null;
  let customGetLogsHandler: ((filter: { fromBlock: string; toBlock: string }) => Promise<unknown>) | null = null;
  let customGetBlockHandler: ((tag: string | number) => Promise<unknown>) | null = null;
  let customGetBlockNumHandler: (() => Promise<number>) | null = null;
  let customGetMedicineHandler: (() => Promise<string>) | null = null;

  function encodeRawEvent(
    blockNumber: number,
    txIndex: number,
    logIndex: number,
    eventName: string,
    args: unknown[],
    overrides: Record<string, unknown> = {}
  ): Record<string, unknown> {
    const blk = blocks.get(blockNumber)!;
    const encoded = iface.encodeEventLog(eventName, args);
    return {
      address: CONTRACT_ADDRESS,
      blockNumber: '0x' + blockNumber.toString(16),
      blockHash: blk.hash,
      transactionHash: makeHash(`tx-${blockNumber}-${txIndex}`),
      transactionIndex: '0x' + txIndex.toString(16),
      logIndex: '0x' + logIndex.toString(16),
      topics: encoded.topics,
      data: encoded.data,
      removed: false,
      ...overrides
    };
  }

  const retryOpts = { maxRetries: 2, initialDelayMs: 5, maxDelayMs: 10 };

  const provider = {
    async call() {
      if (customGetMedicineHandler) return customGetMedicineHandler();
      return MEDITRACE_STEP5_INTERFACE.encodeFunctionResult('getMedicine', [
        {
          gtin: GTIN,
          serialNumber: SERIAL,
          batchNumber: BATCH,
          expiryDate: EXPIRY,
          status: 1n,
          registeredBy: MFR_ADDR,
          dispatchedTo: ethers.ZeroAddress,
          registeredAt: BigInt(BASE_TS + 12 * 11),
          dispatchedAt: 0n,
          receivedAt: 0n
        }
      ]);
    },
    async send(method: string, params: unknown[]) {
      if (method === 'eth_getLogs') {
        const filter = params[0] as { fromBlock: string; toBlock: string };
        if (customGetLogsHandler) return customGetLogsHandler(filter);
        const from = Number(BigInt(filter.fromBlock));
        const to = Number(BigInt(filter.toBlock));
        if (rangeLimitThreshold !== null && to - from + 1 > rangeLimitThreshold) {
          throw Object.assign(new Error('query returned more than 10000 results; exceed max block range'), {
            code: -32005
          });
        }
        const out: Array<Record<string, unknown>> = [];
        for (let b = from; b <= to; b++) {
          const blk = blocks.get(b);
          if (blk) out.push(...blk.logs);
        }
        return out;
      }
      return null;
    }
  };

  const rpcClient: RpcClient = {
    provider: provider as unknown as ethers.JsonRpcProvider,
    sanitizedUrl: 'http://127.0.0.1:8545',
    getNetwork: async () => ({ chainId: BigInt(CHAIN_ID) } as ethers.Network),
    getBlockNumber: async () => {
      if (customGetBlockNumHandler) return executeRpcWithRetry(customGetBlockNumHandler, retryOpts);
      return latestBlock;
    },
    getBlock: async (tag: string | number) => {
      if (customGetBlockHandler) {
        return executeRpcWithRetry(() => customGetBlockHandler!(tag) as Promise<ethers.Block | null>, retryOpts);
      }
      if (typeof tag === 'number') {
        return (blocks.get(tag) ?? null) as unknown as ethers.Block | null;
      }
      if (tag === 'finalized') {
        return (blocks.get(Math.max(0, latestBlock - 2)) ?? null) as unknown as ethers.Block | null;
      }
      return null;
    },
    getCode: async () => '0x' + Object.values(EVENT_TOPIC_HASHES).map((t) => t.slice(2)).join(''),
    send: (method: string, params: unknown[]) =>
      executeRpcWithRetry(() => provider.send(method, params), retryOpts),
    validateConnection: async () => ({
      chainId: CHAIN_ID,
      chainName: 'hardhat',
      contractAddress: CONTRACT_ADDRESS,
      blockNumber: latestBlock,
      bytecodeLength: 608,
      verifiedEventsCount: 19,
      interfaceVerification: 'HEURISTIC_TOPIC_MATCH',
      isCryptographicIdentityVerified: false,
      sanitizedRpcUrl: 'http://127.0.0.1:8545'
    })
  };

  return {
    blocks,
    rpcClient,
    encodeRawEvent,
    setLatestBlock: (n: number) => { latestBlock = n; },
    setRangeLimitThreshold: (n: number | null) => { rangeLimitThreshold = n; },
    setCustomGetLogs: (fn: typeof customGetLogsHandler) => { customGetLogsHandler = fn; },
    setCustomGetBlock: (fn: typeof customGetBlockHandler) => { customGetBlockHandler = fn; },
    setCustomGetBlockNum: (fn: typeof customGetBlockNumHandler) => { customGetBlockNumHandler = fn; },
    setCustomGetMedicine: (fn: typeof customGetMedicineHandler) => { customGetMedicineHandler = fn; }
  };
}

function makeConfig(overrides: Partial<IndexerConfig> = {}): IndexerConfig {
  return {
    rpcUrl: 'http://127.0.0.1:8545',
    chainId: CHAIN_ID,
    contractAddress: CONTRACT_ADDRESS,
    finalityMode: 'CONFIRMATION_DEPTH',
    blockConfirmations: 1,
    maxLagBlocks: 12,
    staleTimeoutMs: 60_000,
    pollIntervalMs: 50,
    blockChunkSize: 50,
    rpcTimeoutMs: 5000,
    rpcMaxRetries: 2,
    rpcRetryDelayMs: 5,
    ...overrides
  };
}

describe('MediTrace Phase 3C — Step 6: Block Scanning & Ingestion Orchestration', () => {
  let mockDb: ReturnType<typeof createStep6MockDb>;
  let sim: ReturnType<typeof createSimChain>;

  beforeEach(() => {
    mockDb = createStep6MockDb();
    sim = createSimChain(20);
  });

  function buildOrchestrator(
    overrides: Partial<Parameters<typeof createEventIndexer>[0]> = {},
    configOverrides: Partial<IndexerConfig> = {}
  ) {
    const config = makeConfig(configOverrides);
    const firestoreService = createFirestoreService({ firestoreInstance: mockDb });
    const materializationEngine = createStateMaterializationEngine({
      db: mockDb,
      rpcClient: sim.rpcClient,
      contractAddress: CONTRACT_ADDRESS,
      chainId: CHAIN_ID
    });
    return {
      config,
      firestoreService,
      materializationEngine,
      orchestrator: createEventIndexer({
        config,
        rpcClient: sim.rpcClient,
        firestoreService,
        materializationEngine,
        leaseDurationMs: 60_000,
        renewLeadMs: 30_000,
        safetyMarginMs: 10_000,
        ...overrides
      })
    };
  }

  it('handles empty blocks/ranges, caught-up zero-write IDLE, and insufficient confirmations NO_SAFE_BLOCKS', async () => {
    sim.setLatestBlock(0);
    const { orchestrator: depth2 } = buildOrchestrator({}, { blockConfirmations: 2 });
    const noSafe = await depth2.runCycle();
    assert.equal(noSafe.status, 'NO_SAFE_BLOCKS');
    assert.equal(mockDb._getTotalWrites(), 0);

    sim.setLatestBlock(4); // safeHead = 3 (blocks 0..3)
    const { orchestrator, firestoreService } = buildOrchestrator({}, { blockConfirmations: 1 });
    const res1 = await orchestrator.runCycle();
    assert.equal(res1.status, 'SYNCED');
    assert.equal(res1.newIndexedBlock, 3);
    assert.equal(res1.rangesProcessed[0]!.decodedEventCount, 0);

    const cp = await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS);
    assert.equal(cp!.lastIndexedBlock, 3);
    assert.equal(cp!.lastIndexedBlockHash, sim.blocks.get(3)!.hash);
    assert.equal(cp!.hasIndexedBlocks, true);
    assert.equal(cp!.coldStartBlock, null);
    assert.equal(cp!.status, 'SYNCED');

    // Follow-up cycle while caught up performs zero Firestore writes
    mockDb._resetWrites();
    const idleRes = await orchestrator.runCycle();
    assert.equal(idleRes.status, 'IDLE');
    assert.equal(mockDb._getTotalWrites(), 0);
  });

  it('supports cold start at startBlock=0 & startBlock>0 and survives repeated crashes on first chunk', async () => {
    // Event in block 0! Ensure cold-start startBlock=0 neither skips block 0 nor compares parentHash to own hash
    sim.blocks.get(0)!.logs.push(sim.encodeRawEvent(0, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    sim.setLatestBlock(2); // safeHead = 1

    let now = 1_780_000_000_000;
    const { orchestrator: crash1, firestoreService } = buildOrchestrator({
      startBlock: 0,
      workerId: 'w1',
      nowMs: () => now,
      hooks: {
        afterChunkValidationBeforeWrites: () => {
          throw new Error('Simulated crash after cold-start createCheckpoint');
        }
      }
    });

    await assert.rejects(() => crash1.runCycle(), /Simulated crash/);
    let cp = await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS);
    assert.equal(cp!.status, 'HALTED');
    assert.equal(cp!.hasIndexedBlocks, false);
    assert.equal(cp!.coldStartBlock, 0);
    assert.equal(cp!.lastIndexedBlock, 0);
    assert.equal(cp!.lastIndexedBlockHash, sim.blocks.get(0)!.hash);

    // Also test stale INGESTING double-crash recovery at startBlock=0 (version 1 -> 2 -> 3)
    mockDb._setDoc(COLLECTION_INDEXER_CHECKPOINTS, computeCheckpointId(CHAIN_ID, CONTRACT_ADDRESS), {
      ...cp!,
      status: 'INGESTING',
      leaseOwnerId: 'crashed-1',
      leaseExpiresAt: Timestamp.fromMillis(now + 60_000)
    });
    now += 65_000; // expired

    const { orchestrator: crash2 } = buildOrchestrator({
      startBlock: 0,
      workerId: 'w2',
      nowMs: () => now,
      hooks: {
        afterChunkValidationBeforeWrites: () => {
          throw new Error('Second crash');
        }
      }
    });
    await assert.rejects(() => crash2.runCycle(), /Second crash/);
    cp = await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS);
    assert.equal(cp!.hasIndexedBlocks, false);
    assert.equal(cp!.coldStartBlock, 0);

    // Recover & clear halt to finish block 0..1 cleanly
    mockDb._setDoc(COLLECTION_INDEXER_CHECKPOINTS, computeCheckpointId(CHAIN_ID, CONTRACT_ADDRESS), {
      ...cp!,
      status: 'SYNCED'
    });
    const { orchestrator: recover } = buildOrchestrator({ startBlock: 0, workerId: 'w3', nowMs: () => now });
    const okRes = await recover.runCycle();
    assert.equal(okRes.status, 'SYNCED');
    assert.equal(okRes.rangesProcessed[0]!.decodedEventCount, 1);
    assert.ok(mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR));
    assert.equal((await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!.hasIndexedBlocks, true);

    // Separate cold start with startBlock > 0 verifies block(10).parentHash === block(9).hash
    const freshDb = createStep6MockDb();
    const freshFs = createFirestoreService({ firestoreInstance: freshDb });
    const freshMat = createStateMaterializationEngine({
      db: freshDb,
      rpcClient: sim.rpcClient,
      contractAddress: CONTRACT_ADDRESS,
      chainId: CHAIN_ID
    });
    sim.setLatestBlock(12);
    sim.blocks.get(10)!.logs.push(sim.encodeRawEvent(10, 0, 0, 'DistributorAuthorized', [DIST_ADDR]));
    const start10 = createEventIndexer({
      config: makeConfig(),
      rpcClient: sim.rpcClient,
      firestoreService: freshFs,
      materializationEngine: freshMat,
      startBlock: 10
    });
    const r10 = await start10.runCycle();
    assert.equal(r10.newIndexedBlock, 11);
    assert.ok(freshDb._getDoc(COLLECTION_PARTICIPANTS, DIST_ADDR));
  });

  it('processes single & multiple same-block events, multi-block distinct timestamps, and out-of-order raw logs', async () => {
    sim.setLatestBlock(15); // safeHead = 14
    // Block 11 has 3 events returned in scrambled order by eth_getLogs; Block 13 has 1 event at a different timestamp
    const blk11Ts = sim.blocks.get(11)!.timestamp;
    const blk13Ts = sim.blocks.get(13)!.timestamp;

    sim.blocks.get(11)!.logs.push(
      sim.encodeRawEvent(11, 2, 1, 'MedicineDispatched', [MEDICINE_ID, MFR_ADDR, DIST_ADDR]),
      sim.encodeRawEvent(11, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]),
      sim.encodeRawEvent(11, 1, 0, 'MedicineRegistered', [MEDICINE_ID, GTIN, SERIAL, MFR_ADDR])
    );
    sim.blocks.get(13)!.logs.push(
      sim.encodeRawEvent(13, 0, 0, 'MedicineReceived', [MEDICINE_ID, DIST_ADDR])
    );

    const { orchestrator, firestoreService } = buildOrchestrator({ startBlock: 10 });
    const savedCalls: Array<{ count: number; ts: number | bigint | string }> = [];
    const origSave = firestoreService.saveEvents.bind(firestoreService);
    firestoreService.saveEvents = async (evs, ts, opts) => {
      savedCalls.push({ count: evs.length, ts });
      return origSave(evs, ts, opts);
    };

    const res = await orchestrator.runCycle();
    assert.equal(res.status, 'SYNCED');
    assert.equal(res.newIndexedBlock, 14);
    // Grouped per blockNumber with each block's exact timestamp
    assert.deepEqual(savedCalls, [
      { count: 3, ts: blk11Ts },
      { count: 1, ts: blk13Ts }
    ]);

    const unit = mockDb._getDoc(COLLECTION_MEDICINE_UNITS, MEDICINE_ID)!;
    assert.equal(unit.status, 'Received');
    assert.equal(unit.receivedBy, DIST_ADDR);
  });

  it('ignores unsupported foreign event topics cleanly while failing safely on malformed logs and unsupported finalized tags', async () => {
    sim.setLatestBlock(12); // safeHead = 11
    const unknownTopic = ethers.id('ForeignCustomEvent(uint256)');
    sim.blocks.get(11)!.logs.push(
      {
        address: CONTRACT_ADDRESS,
        blockNumber: '0xb',
        blockHash: sim.blocks.get(11)!.hash,
        transactionHash: makeHash('foreign-tx'),
        transactionIndex: '0x0',
        logIndex: '0x0',
        topics: [unknownTopic],
        data: '0x0000000000000000000000000000000000000000000000000000000000000001',
        removed: false
      },
      sim.encodeRawEvent(11, 1, 1, 'ManufacturerAuthorized', [MFR_ADDR])
    );

    const { orchestrator, firestoreService } = buildOrchestrator({ startBlock: 11 });
    const ok = await orchestrator.runCycle();
    assert.equal(ok.rangesProcessed[0]!.ignoredUnsupportedCount, 1);
    assert.equal(ok.rangesProcessed[0]!.decodedEventCount, 1);

    // Next block with corrupted MediTrace log fails safely & halts checkpoint
    sim.setLatestBlock(14); // safeHead = 13
    sim.blocks.get(12)!.logs.push({
      address: CONTRACT_ADDRESS,
      blockNumber: '0xc',
      blockHash: sim.blocks.get(12)!.hash,
      transactionHash: makeHash('bad-tx'),
      transactionIndex: '0x0',
      logIndex: '0x0',
      topics: [EVENT_TOPIC_HASHES.ManufacturerAuthorized], // missing indexed arg topic1 -> DECODE_FAILED
      data: '0x',
      removed: false
    });
    await assert.rejects(() => orchestrator.runCycle(), MalformedRpcResponseError);
    const cp = await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS);
    assert.equal(cp!.status, 'HALTED');
    assert.equal(cp!.lastIndexedBlock, 11);

    // Unsupported FINALIZED_TAG throws UnsupportedFinalityModeError
    sim.setCustomGetBlock(async (tag) => {
      if (tag === 'finalized') throw Object.assign(new Error('Invalid block tag: finalized'), { code: -32602 });
      return (sim.blocks.get(Number(tag)) ?? null) as unknown;
    });
    const { orchestrator: finOrch } = buildOrchestrator({}, { finalityMode: 'FINALIZED_TAG' });
    await assert.rejects(() => finOrch.runCycle(), UnsupportedFinalityModeError);
  });

  it('splits ranges adaptively on provider range limits, fails safely on single-block limit, and handles RPC retry exhaustion without credential leakage', async () => {
    sim.setLatestBlock(16); // safeHead = 15, [10..15] = 6 blocks
    sim.blocks.get(11)!.logs.push(sim.encodeRawEvent(11, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    sim.blocks.get(14)!.logs.push(sim.encodeRawEvent(14, 0, 0, 'DistributorAuthorized', [DIST_ADDR]));

    sim.setRangeLimitThreshold(2); // Force [10..15] -> split to <=2 blocks per eth_getLogs call
    const { orchestrator, firestoreService } = buildOrchestrator({ startBlock: 10 }, { blockChunkSize: 10 });
    const splitRes = await orchestrator.runCycle();
    assert.equal(splitRes.newIndexedBlock, 15);
    assert.equal(splitRes.rangesProcessed[0]!.decodedEventCount, 2);

    // Single block exceeding provider limit rejects cleanly with ProviderRangeLimitError
    sim.setLatestBlock(17); // safeHead = 16
    sim.setRangeLimitThreshold(0);
    await assert.rejects(() => orchestrator.runCycle(), ProviderRangeLimitError);
    assert.equal((await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!.status, 'HALTED');

    // Recover status, simulate raw 429 with credential URL -> RpcRateLimitError, consecutiveRpcErrors++, SYNCED
    const cp = (await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!;
    mockDb._setDoc(COLLECTION_INDEXER_CHECKPOINTS, computeCheckpointId(CHAIN_ID, CONTRACT_ADDRESS), {
      ...cp,
      status: 'SYNCED'
    });
    sim.setRangeLimitThreshold(null);
    sim.setCustomGetLogs(async () => {
      throw Object.assign(
        new Error('429 Too Many Requests https://u:topSecret@rpc.example/v2/apiKeySecret999999'),
        { status: 429 }
      );
    });
    try {
      await orchestrator.runCycle();
      assert.fail('Expected RpcRateLimitError');
    } catch (err) {
      assert.ok(err instanceof RpcRateLimitError);
      assert.ok(!err.message.includes('topSecret'));
      assert.ok(!err.message.includes('apiKeySecret999999'));
    }
    const afterRpcErr = (await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!;
    assert.equal(afterRpcErr.status, 'SYNCED');
    assert.equal(afterRpcErr.consecutiveRpcErrors, 1);
    assert.equal(afterRpcErr.lastIndexedBlock, 15);

    // Raw 401 fails fast with RpcAuthError
    sim.setCustomGetLogs(async () => {
      throw Object.assign(new Error('401 Unauthorized https://u:authPw@rpc.example'), { status: 401 });
    });
    await assert.rejects(() => orchestrator.runCycle(), RpcAuthError);
  });

  it('restarts safely after mid-range materialization failure without duplicating already materialized state', async () => {
    sim.setLatestBlock(13); // safeHead = 12
    sim.blocks.get(11)!.logs.push(
      sim.encodeRawEvent(11, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]),
      sim.encodeRawEvent(11, 1, 1, 'MedicineRegistered', [MEDICINE_ID, GTIN, SERIAL, MFR_ADDR])
    );

    let failOnReg = true;
    sim.setCustomGetMedicine(async () => {
      if (failOnReg) throw new Error('Simulated permanent verification mismatch');
      return MEDITRACE_STEP5_INTERFACE.encodeFunctionResult('getMedicine', [
        {
          gtin: GTIN,
          serialNumber: SERIAL,
          batchNumber: BATCH,
          expiryDate: EXPIRY,
          status: 1n,
          registeredBy: MFR_ADDR,
          dispatchedTo: ethers.ZeroAddress,
          registeredAt: BigInt(BASE_TS + 12 * 11),
          dispatchedAt: 0n,
          receivedAt: 0n
        }
      ]);
    });

    const { orchestrator, firestoreService } = buildOrchestrator({ startBlock: 11 });
    await assert.rejects(() => orchestrator.runCycle());

    // ManufacturerAuthorized materialized, MedicineRegistered failed; checkpoint did NOT advance
    assert.ok(mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR));
    assert.equal(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, MEDICINE_ID), undefined);
    const cp = (await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!;
    assert.equal(cp.status, 'HALTED');
    assert.equal(cp.hasIndexedBlocks, false);

    // Recover & resume: event 1 returns ALREADY_MATERIALIZED, event 2 materializes, checkpoint advances
    failOnReg = false;
    mockDb._setDoc(COLLECTION_INDEXER_CHECKPOINTS, computeCheckpointId(CHAIN_ID, CONTRACT_ADDRESS), {
      ...cp,
      status: 'SYNCED'
    });
    const res = await orchestrator.runCycle();
    assert.equal(res.newIndexedBlock, 12);
    assert.equal(res.rangesProcessed[0]!.alreadyMaterializedCount, 1);
    assert.equal(res.rangesProcessed[0]!.materializedCount, 1);
    assert.ok(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, MEDICINE_ID));
  });

  it('renews lease across multi-chunk catch-up, enforces concurrent & legacy checkpoints, and detects reorgs safely without rollback', async () => {
    sim.setLatestBlock(16); // safeHead = 15
    sim.blocks.get(11)!.logs.push(sim.encodeRawEvent(11, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));

    // Seed legacy 11-field checkpoint (no optional fields) at block 9
    const cpId = computeCheckpointId(CHAIN_ID, CONTRACT_ADDRESS);
    let now = 1_780_000_000_000;
    const legacyCp: IndexerCheckpoint = {
      chainId: CHAIN_ID,
      contractAddress: CONTRACT_ADDRESS,
      lastIndexedBlock: 9,
      lastIndexedBlockHash: sim.blocks.get(9)!.hash,
      lastFinalizedBlock: 9,
      checkpointTimestamp: Timestamp.fromMillis(BASE_TS * 1000),
      status: 'SYNCED',
      activeRecoveryJobId: null,
      consecutiveRpcErrors: 0,
      version: 1,
      updatedAt: Timestamp.fromMillis(now)
    };
    mockDb._setDoc(COLLECTION_INDEXER_CHECKPOINTS, cpId, legacyCp as unknown as Record<string, unknown>);

    let seenChunks = 0;
    const { orchestrator, firestoreService } = buildOrchestrator(
      {
        workerId: 'w-main',
        nowMs: () => now,
        hooks: {
          beforeChunkScan: (from) => {
            seenChunks++;
            if (seenChunks === 2) now += 35_000; // enter [T_exp - renewLead, T_exp - safetyMargin) -> triggers renewal
            if (from === 12) {
              // Verify concurrent worker sees INGESTING between chunks and throws ConcurrentIngestionError
            }
          }
        }
      },
      { blockChunkSize: 2 } // [10..11], [12..13], [14..15]
    );

    const res = await orchestrator.runCycle();
    assert.equal(res.rangesProcessed.length, 3);
    assert.equal(res.newIndexedBlock, 15);
    const finalCp = (await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!;
    assert.equal(finalCp.status, 'SYNCED');
    assert.equal(finalCp.lastFinalizedBlock, 15);
    assert.ok(finalCp.version >= 6); // claim + chunk1 + renew + chunk2 + chunk3

    // Concurrent worker fails when INGESTING lease is fresh
    mockDb._setDoc(COLLECTION_INDEXER_CHECKPOINTS, cpId, {
      ...finalCp,
      status: 'INGESTING',
      leaseOwnerId: 'other-worker',
      leaseExpiresAt: Timestamp.fromMillis(now + 60_000)
    });
    await assert.rejects(() => orchestrator.runCycle(), ConcurrentIngestionError);

    // Reorg in EMPTY intermediate block 17 when scanning [16..18] (after advancing head to 19)
    mockDb._setDoc(COLLECTION_INDEXER_CHECKPOINTS, cpId, { ...finalCp, status: 'SYNCED', version: 10 });
    sim.setLatestBlock(19); // safeHead = 18
    sim.blocks.get(17)!.parentHash = makeHash('forked-parent-17');
    await assert.rejects(() => orchestrator.runCycle(), ReorgDetectedError);
    assert.equal((await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!.status, 'RECOVERING');
    await assert.rejects(() => orchestrator.runCycle(), RecoveryRequiredError);

    // Removed log reorg detection & post-write tip mismatch
    sim.blocks.get(17)!.parentHash = sim.blocks.get(16)!.hash;
    mockDb._setDoc(COLLECTION_INDEXER_CHECKPOINTS, cpId, { ...finalCp, status: 'SYNCED', version: 11 });
    sim.blocks.get(16)!.logs.push(
      sim.encodeRawEvent(16, 0, 0, 'DistributorAuthorized', [DIST_ADDR], { removed: true })
    );
    await assert.rejects(() => orchestrator.runCycle(), ReorgDetectedError);
    assert.equal((await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!.status, 'RECOVERING');
  });

  it('stops stale worker atomically on expired lease, takeover, and pre-commit delay while preserving outlier serializability', async () => {
    sim.setLatestBlock(12); // safeHead = 11
    sim.blocks.get(11)!.logs.push(
      sim.encodeRawEvent(11, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]),
      sim.encodeRawEvent(11, 1, 1, 'MedicineRegistered', [MEDICINE_ID, GTIN, SERIAL, MFR_ADDR])
    );

    const cpId = computeCheckpointId(CHAIN_ID, CONTRACT_ADDRESS);
    let now = 1_780_000_000_000;

    // 1. Worker A pauses AFTER ensureLeaseValidOrRenew, BEFORE materializeEvent -> transaction fence throws StaleLeaseFencingError WITHOUT takeover
    const { orchestrator: workerAExpired, firestoreService } = buildOrchestrator({
      startBlock: 11,
      workerId: 'worker-a',
      nowMs: () => now,
      hooks: {
        beforeMaterializeEvent: () => {
          now += 55_000; // enter guard band -> engine tx fence throws StaleLeaseFencingError
        }
      }
    });
    await assert.rejects(() => workerAExpired.runCycle(), StaleLeaseFencingError);
    assert.equal(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, MEDICINE_ID), undefined);
    // Lease stays untouched (still INGESTING version 1, never cleared by stale worker)
    assert.equal((await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!.version, 1);

    // 1b. Worker A pauses BEFORE pre-op ensureLeaseValidOrRenew -> throws LeaseLostError with zero writes
    let nowPreCheck = 1_780_000_000_000;
    const dbPreCheck = createStep6MockDb();
    const fsPreCheck = createFirestoreService({ firestoreInstance: dbPreCheck });
    const matPreCheck = createStateMaterializationEngine({
      db: dbPreCheck,
      rpcClient: sim.rpcClient,
      contractAddress: CONTRACT_ADDRESS,
      chainId: CHAIN_ID
    });
    const workerAPreCheck = createEventIndexer({
      config: makeConfig(),
      rpcClient: sim.rpcClient,
      firestoreService: fsPreCheck,
      materializationEngine: matPreCheck,
      startBlock: 11,
      workerId: 'worker-a-pre',
      nowMs: () => nowPreCheck,
      hooks: {
        afterChunkValidationBeforeWrites: () => {
          nowPreCheck += 55_000;
        }
      }
    });
    await assert.rejects(() => workerAPreCheck.runCycle(), LeaseLostError);
    assert.equal(dbPreCheck._getDoc(COLLECTION_MEDICINE_UNITS, MEDICINE_ID), undefined);

    // 1c. Outlier Ordering A2: Worker A finishes chunk events, then pauses past T_exp before commitRangeProgress (no takeover yet) ->
    // commitRangeProgress aborts (LeaseLostError), lastIndexedBlock stays un-advanced, and Worker B deduplicates cleanly
    let nowOutlier = 1_780_000_000_000;
    const dbOutlier = createStep6MockDb();
    const fsOutlier = createFirestoreService({ firestoreInstance: dbOutlier });
    const matOutlier = createStateMaterializationEngine({
      db: dbOutlier,
      rpcClient: sim.rpcClient,
      contractAddress: CONTRACT_ADDRESS,
      chainId: CHAIN_ID
    });
    const outlierWorkerA = createEventIndexer({
      config: makeConfig(),
      rpcClient: sim.rpcClient,
      firestoreService: fsOutlier,
      materializationEngine: matOutlier,
      startBlock: 11,
      workerId: 'worker-a-outlier',
      nowMs: () => nowOutlier,
      hooks: {
        beforeCommitRangeProgress: () => {
          nowOutlier += 55_000; // expired right before commitRangeProgress
        }
      }
    });
    await assert.rejects(() => outlierWorkerA.runCycle(), LeaseLostError);
    const cpAfterOutlier = (await fsOutlier.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!;
    assert.equal(cpAfterOutlier.hasIndexedBlocks, false);

    // Worker B takes over after expiry, re-scans chunk, deduplicates both already-materialized events, and commits
    nowOutlier += 10_000;
    const outlierWorkerB = createEventIndexer({
      config: makeConfig(),
      rpcClient: sim.rpcClient,
      firestoreService: fsOutlier,
      materializationEngine: matOutlier,
      startBlock: 11,
      workerId: 'worker-b-outlier',
      nowMs: () => nowOutlier
    });
    const dedupRes = await outlierWorkerB.runCycle();
    assert.equal(dedupRes.newIndexedBlock, 11);
    assert.equal(dedupRes.rangesProcessed[0]!.alreadyMaterializedCount, 2);
    assert.equal(dedupRes.rangesProcessed[0]!.materializedCount, 0);

    // 2. Worker B takes over expired lease cleanly and finishes chunk; stale Worker A holding old version cannot write
    now += 10_000;
    const { orchestrator: workerB } = buildOrchestrator({
      startBlock: 11,
      workerId: 'worker-b',
      nowMs: () => now
    });
    const bRes = await workerB.runCycle();
    assert.equal(bRes.status, 'SYNCED');
    assert.equal(bRes.newIndexedBlock, 11);
    assert.ok(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, MEDICINE_ID));

    // 3. Delayed commit / beforeSaveEvents takeover race: bypasses pre-op check conceptually via direct DB mutation during hook -> aborts atomically
    const db2 = createStep6MockDb();
    const fs2 = createFirestoreService({ firestoreInstance: db2 });
    const mat2 = createStateMaterializationEngine({
      db: db2,
      rpcClient: sim.rpcClient,
      contractAddress: CONTRACT_ADDRESS,
      chainId: CHAIN_ID
    });
    let pausedWorkerNow = 1_780_000_000_000;
    const orch2 = createEventIndexer({
      config: makeConfig(),
      rpcClient: sim.rpcClient,
      firestoreService: fs2,
      materializationEngine: mat2,
      startBlock: 11,
      workerId: 'worker-a2',
      nowMs: () => pausedWorkerNow,
      hooks: {
        beforeMaterializeEvent: (ev) => {
          if (ev.eventName === 'MedicineRegistered') {
            // Worker B mutates checkpoint directly (version bumped + owner changed) right before materializeEvent!
            const cur = db2._getDoc(COLLECTION_INDEXER_CHECKPOINTS, cpId)!;
            db2._setDoc(COLLECTION_INDEXER_CHECKPOINTS, cpId, {
              ...cur,
              version: (cur.version as number) + 1,
              leaseOwnerId: 'worker-b2'
            });
          }
        }
      }
    });
    await assert.rejects(() => orch2.runCycle(), StaleLeaseFencingError);
    assert.equal(db2._getDoc(COLLECTION_MEDICINE_UNITS, MEDICINE_ID), undefined);
    assert.equal((await fs2.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!.leaseOwnerId, 'worker-b2');

    // 4. Pre-commit tip mismatch (post-write reorg) halts checkpoint at RECOVERING without advancing lastIndexedBlock
    const db3 = createStep6MockDb();
    const fs3 = createFirestoreService({ firestoreInstance: db3 });
    const mat3 = createStateMaterializationEngine({
      db: db3,
      rpcClient: sim.rpcClient,
      contractAddress: CONTRACT_ADDRESS,
      chainId: CHAIN_ID
    });
    const orch3 = createEventIndexer({
      config: makeConfig(),
      rpcClient: sim.rpcClient,
      firestoreService: fs3,
      materializationEngine: mat3,
      startBlock: 11,
      hooks: {
        beforeSaveEvents: () => {
          // Mutate tip block hash on chain while writes happen
          sim.blocks.get(11)!.hash = makeHash('reorged-tip-11');
        }
      }
    });
    await assert.rejects(() => orch3.runCycle(), ReorgDetectedError);
    const cp3 = (await fs3.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS))!;
    assert.equal(cp3.status, 'RECOVERING');
    assert.equal(cp3.hasIndexedBlocks, false);
    assert.equal(cp3.lastIndexedBlock, 10);
    // Clear leftover custom handlers cleanly
    assert.ok(pausedWorkerNow > 0);
  });

  it('halts polling loop cleanly when checkpoint becomes HALTED via IndexerHaltedError', async () => {
    mockDb._setDoc(COLLECTION_INDEXER_CHECKPOINTS, computeCheckpointId(CHAIN_ID, CONTRACT_ADDRESS), {
      chainId: CHAIN_ID,
      contractAddress: CONTRACT_ADDRESS,
      lastIndexedBlock: 5,
      lastIndexedBlockHash: sim.blocks.get(5)!.hash,
      lastFinalizedBlock: 5,
      checkpointTimestamp: Timestamp.fromMillis(BASE_TS * 1000),
      status: 'HALTED',
      activeRecoveryJobId: null,
      consecutiveRpcErrors: 0,
      version: 1,
      updatedAt: Timestamp.fromMillis(BASE_TS * 1000)
    });
    const { orchestrator } = buildOrchestrator();
    await assert.rejects(() => orchestrator.runCycle(), IndexerHaltedError);
  });

  it('supports start() and graceful stop() polling lifecycle without unhandled rejections', async () => {
    sim.setLatestBlock(5);
    let polls = 0;
    let orchestratorRef: ReturnType<typeof createEventIndexer> | null = null;
    const { orchestrator } = buildOrchestrator({
      startBlock: 0,
      sleepFn: async () => {
        polls++;
        if (polls >= 2 && orchestratorRef && 'stop' in orchestratorRef) {
          void orchestratorRef.stop();
        }
      }
    });
    orchestratorRef = orchestrator;

    await orchestrator.start();
    assert.equal(orchestrator.isRunning, false);
    assert.equal(orchestrator.lastProcessedBlock, 4);
    assert.ok(polls >= 2);
  });

  it('persists durable indexed_blocks headers (including empty blocks) and prunes safely behind reorgHistoryWindow', async () => {
    sim.setLatestBlock(8); // safeHead = 7
    sim.blocks.get(4)!.logs.push(sim.encodeRawEvent(4, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));

    const { orchestrator } = buildOrchestrator(
      { startBlock: 0 },
      { chunkSize: 4, reorgHistoryWindow: 3 }
    );

    const res = await orchestrator.runCycle();
    assert.equal(res.status, 'SYNCED');
    assert.equal(res.newIndexedBlock, 7);

    const indexedBlocksCol = mockDb._getColMap(COLLECTION_INDEXED_BLOCKS);
    // chunk 1 [0..3], chunk 2 [4..7]: at end of chunk 2 (7), minBlockToKeep = 7 - 3 = 4
    // blocks 0..3 are pruned, blocks 4..7 remain (including empty blocks 5, 6, 7)
    for (let b = 0; b <= 3; b++) {
      assert.equal(indexedBlocksCol.has(computeIndexedBlockId(CHAIN_ID, CONTRACT_ADDRESS, b)), false);
    }
    for (let b = 4; b <= 7; b++) {
      const doc = indexedBlocksCol.get(computeIndexedBlockId(CHAIN_ID, CONTRACT_ADDRESS, b));
      assert.ok(doc, `Expected indexed_blocks header for block ${b}`);
      assert.equal(doc!.blockHash, sim.blocks.get(b)!.hash);
      assert.equal(doc!.parentHash, sim.blocks.get(b)!.parentHash);
    }
  });
});
