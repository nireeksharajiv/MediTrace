import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { FieldPath, Timestamp } from 'firebase-admin/firestore';
import type { IndexerConfig } from '../src/config/index.js';
import { MEDITRACE_ABI } from '../src/contracts/index.js';
import {
  COLLECTION_BLOCKCHAIN_EVENTS,
  COLLECTION_INDEXED_BLOCKS,
  COLLECTION_INDEXER_CHECKPOINTS,
  COLLECTION_RECOVERY_JOBS,
  computeCheckpointId,
  computeIndexedBlockId,
  createFirestoreService,
  SUBCOLLECTION_ENTITY_STAGES,
  SUBCOLLECTION_WORK_ITEMS,
  type IndexerCheckpoint,
  type RecoveryJobMetadata,
  type RecoveryPhase
} from '../src/firestore/index.js';
import { createEventIndexer, ZERO_HASH_32 } from '../src/indexing/index.js';
import {
  COLLECTION_BATCHES,
  COLLECTION_DEFECT_REPORTS,
  COLLECTION_MATERIALIZED_EVENT_RECEIPTS,
  COLLECTION_MEDICINE_UNITS,
  COLLECTION_PARTICIPANTS,
  COLLECTION_TRANSFER_AUTHORIZATIONS,
  createStateMaterializationEngine,
  deriveGlobalBatchKey,
  deriveMedicineId,
  deriveMfrBatchKey,
  globalBatchDocId,
  MEDITRACE_STEP5_INTERFACE,
  mfrBatchDocId,
  transferAuthorizationDocId
} from '../src/materialization/index.js';
import {
  createRecoveryManager,
  DeepReorgError,
  MAX_ATOMIC_SWAP_ENTITIES,
  RecoveryCorruptionError,
  RecoveryLeaseLostError,
  StaleRecoveryLeaseError
} from '../src/recovery/index.js';
import type { RpcClient } from '../src/rpc/index.js';

const CHAIN_ID = 31337;
const CONTRACT_ADDRESS = '0x5FbDB2315678afecb367f032d93F642f64180aa3'.toLowerCase();
const MFR_ADDR = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'.toLowerCase();
const DIST_ADDR = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'.toLowerCase();
const REPORTER_ADDR = '0x90F79bf6EB2c4f870365E785982E1f101E93b906'.toLowerCase();
const BASE_TS = 1780000000;
const iface = new ethers.Interface(MEDITRACE_ABI);
const docIdSentinel = FieldPath.documentId();

function makeHash(seed: number | string): string {
  const raw = typeof seed === 'number' ? seed.toString(16) : Buffer.from(seed).toString('hex');
  return '0x' + raw.padStart(64, 'a').slice(-64);
}

function makeConfig(overrides: Partial<IndexerConfig> = {}): IndexerConfig {
  return {
    rpcUrl: 'https://rpc.example/v2/secret-key',
    contractAddress: CONTRACT_ADDRESS,
    chainId: CHAIN_ID,
    finalityMode: 'CONFIRMATION_DEPTH',
    blockConfirmations: 1,
    pollIntervalMs: 5,
    blockChunkSize: 10,
    maxLagBlocks: 1000,
    staleTimeoutMs: 60_000,
    rpcTimeoutMs: 5000,
    rpcMaxRetries: 2,
    rpcRetryDelayMs: 5,
    reorgHistoryWindow: 256,
    ...overrides
  };
}

function createRecoveryMockDb() {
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
  let maxTxWrites = 0;

  function resolveFieldVal(id: string, record: Record<string, unknown>, field: unknown): unknown {
    if (
      field === '__name__' ||
      field === docIdSentinel ||
      (typeof field === 'object' && field !== null && String(field) === String(docIdSentinel))
    ) {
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
            if (f.op === '<') {
              return typeof v === 'number' && typeof f.val === 'number' ? v < f.val : String(v) < String(f.val);
            }
            if (f.op === '<=') {
              return typeof v === 'number' && typeof f.val === 'number' ? v <= f.val : String(v) <= String(f.val);
            }
            if (f.op === '>') {
              return typeof v === 'number' && typeof f.val === 'number' ? v > f.val : String(v) > String(f.val);
            }
            if (f.op === '>=') {
              return typeof v === 'number' && typeof f.val === 'number' ? v >= f.val : String(v) >= String(f.val);
            }
            if (f.op === 'in' && Array.isArray(f.val)) return f.val.includes(v);
            if (f.op === 'array-contains') return Array.isArray(v) && v.includes(f.val);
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
              const o = orders[i]!;
              const cmp = compareMockVals(
                resolveFieldVal(id, rec, o.field),
                afterVals[i]
              );
              if (cmp !== 0) return o.dir === 'desc' ? cmp < 0 : cmp > 0;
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
    _getMaxTxWrites() {
      return maxTxWrites;
    },
    _resetCounters() {
      totalWrites = 0;
      maxTxWrites = 0;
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
            return {
              id: refOrQuery.id,
              ref: refOrQuery,
              exists: data !== undefined,
              data: () => (data ? { ...data } : undefined)
            };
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
      if (stagedWrites.length > maxTxWrites) {
        maxTxWrites = stagedWrites.length;
      }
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

function createReorgSimChain(headBlock: number) {
  const blocks = new Map<number, SimBlock>();
  const medicineRegistry = new Map<
    string,
    { gtin: string; serialNumber: string; batchNumber: string; expiryDate: string; registeredBy: string; registeredAt: number }
  >();
  const defectTxs = new Map<
    string,
    {
      from: string;
      data: string;
      blockNumber: number;
      blockHash: string;
      logIndex: number;
      transactionIndex: number;
    }
  >();

  let latestBlock = headBlock;

  function initChain(upTo: number, seedPrefix = 'canon') {
    blocks.clear();
    for (let b = 0; b <= upTo; b++) {
      blocks.set(b, {
        number: b,
        hash: makeHash(`${seedPrefix}-${b}`),
        parentHash: b === 0 ? ZERO_HASH_32 : blocks.get(b - 1)!.hash,
        timestamp: BASE_TS + b * 12,
        logs: []
      });
    }
    latestBlock = upTo;
  }

  initChain(headBlock);

  function encodeRawEvent(
    blockNumber: number,
    txIndex: number,
    logIndex: number,
    eventName: string,
    args: unknown[],
    txHashSeed?: string
  ) {
    const blk = blocks.get(blockNumber)!;
    const fragment = iface.getEvent(eventName)!;
    const encoded = iface.encodeEventLog(fragment, args);
    const txHash = makeHash(txHashSeed ?? `tx-${blk.hash}-${txIndex}`);
    return {
      address: CONTRACT_ADDRESS,
      blockNumber: '0x' + blockNumber.toString(16),
      blockHash: blk.hash,
      transactionHash: txHash,
      transactionIndex: '0x' + txIndex.toString(16),
      logIndex: '0x' + logIndex.toString(16),
      topics: encoded.topics,
      data: encoded.data,
      removed: false
    };
  }

  function registerMedicineMeta(
    gtin: string,
    serialNumber: string,
    batchNumber: string,
    expiryDate: string,
    registeredBy: string,
    blockNumber: number
  ) {
    medicineRegistry.set(`${gtin}:${serialNumber}`, {
      gtin,
      serialNumber,
      batchNumber,
      expiryDate,
      registeredBy: registeredBy.toLowerCase(),
      registeredAt: blocks.get(blockNumber)!.timestamp
    });
  }

  function addDefectReport(
    blockNumber: number,
    txIndex: number,
    logIndex: number,
    manufacturer: string,
    gtin: string,
    batchNumber: string,
    reason: string,
    evidenceURI: string,
    reporter = REPORTER_ADDR
  ) {
    const mfrBatchKey = deriveMfrBatchKey(manufacturer, gtin, batchNumber);
    const ts = blocks.get(blockNumber)!.timestamp;
    const rawLog = encodeRawEvent(
      blockNumber,
      txIndex,
      logIndex,
      'DefectReported',
      [mfrBatchKey, reporter, gtin, batchNumber, reason, evidenceURI, ts],
      `defect-${blockNumber}-${txIndex}`
    );
    const calldata = MEDITRACE_STEP5_INTERFACE.encodeFunctionData('reportDefect', [
      manufacturer,
      gtin,
      batchNumber,
      reason,
      evidenceURI
    ]);
    defectTxs.set(rawLog.transactionHash.toLowerCase(), {
      from: reporter.toLowerCase(),
      data: calldata,
      blockNumber,
      blockHash: blocks.get(blockNumber)!.hash,
      logIndex,
      transactionIndex: txIndex
    });
    blocks.get(blockNumber)!.logs.push(rawLog);
    return rawLog;
  }

  function addMedicineRegistered(
    blockNumber: number,
    txIndex: number,
    logIndex: number,
    gtin: string,
    serialNumber: string,
    batchNumber: string,
    expiryDate = '2030-12-31',
    manufacturer = MFR_ADDR
  ) {
    const medicineId = deriveMedicineId(gtin, serialNumber);
    registerMedicineMeta(gtin, serialNumber, batchNumber, expiryDate, manufacturer, blockNumber);
    const rawLog = encodeRawEvent(
      blockNumber,
      txIndex,
      logIndex,
      'MedicineRegistered',
      [medicineId, gtin, serialNumber, manufacturer],
      `reg-${blocks.get(blockNumber)!.hash}-${txIndex}-${gtin}-${serialNumber}`
    );
    blocks.get(blockNumber)!.logs.push(rawLog);
    return { medicineId, rawLog };
  }

  function forkFrom(
    forkPointInclusive: number,
    newHead: number,
    forkTag: string
  ) {
    for (let b = forkPointInclusive + 1; b <= newHead; b++) {
      const parentHash = blocks.get(b - 1)!.hash;
      blocks.set(b, {
        number: b,
        hash: makeHash(`${forkTag}-${b}`),
        parentHash,
        timestamp: BASE_TS + b * 12 + 1,
        logs: []
      });
    }
    // Truncate tail if newHead < old latest
    for (const key of Array.from(blocks.keys())) {
      if (key > newHead) blocks.delete(key);
    }
    latestBlock = newHead;
  }

  const provider = {
    async call({ data }: { data: string }) {
      const parsed = MEDITRACE_STEP5_INTERFACE.decodeFunctionData('getMedicine', data);
      const [gtin, serial] = parsed as [string, string];
      const m = medicineRegistry.get(`${gtin}:${serial}`);
      if (!m) throw new Error(`Unknown medicine ${gtin}:${serial}`);
      return MEDITRACE_STEP5_INTERFACE.encodeFunctionResult('getMedicine', [
        {
          gtin: m.gtin,
          serialNumber: m.serialNumber,
          batchNumber: m.batchNumber,
          expiryDate: m.expiryDate,
          status: 1n,
          registeredBy: m.registeredBy,
          dispatchedTo: ethers.ZeroAddress,
          registeredAt: BigInt(m.registeredAt),
          dispatchedAt: 0n,
          receivedAt: 0n
        }
      ]);
    },
    async getTransaction(txHash: string) {
      const entry = defectTxs.get(txHash.toLowerCase());
      if (!entry) return null;
      return {
        hash: txHash.toLowerCase(),
        to: CONTRACT_ADDRESS,
        from: entry.from,
        data: entry.data
      };
    },
    async getTransactionReceipt(txHash: string) {
      const entry = defectTxs.get(txHash.toLowerCase());
      if (!entry) return null;
      return {
        hash: txHash.toLowerCase(),
        status: 1,
        blockNumber: entry.blockNumber,
        blockHash: entry.blockHash,
        transactionIndex: entry.transactionIndex,
        logs: [{ index: entry.logIndex, address: CONTRACT_ADDRESS }]
      };
    },
    async send(method: string, params: unknown[]) {
      if (method === 'eth_getLogs') {
        const filter = (params[0] ?? {}) as { fromBlock?: string; toBlock?: string };
        const from = Number(BigInt(filter.fromBlock ?? '0x0'));
        const to = Number(BigInt(filter.toBlock ?? '0x0'));
        const result: unknown[] = [];
        for (let b = from; b <= to; b++) {
          const blk = blocks.get(b);
          if (blk) result.push(...blk.logs);
        }
        return result;
      }
      if (method === 'eth_blockNumber') {
        return '0x' + latestBlock.toString(16);
      }
      if (method === 'eth_getBlockByNumber') {
        const tag = params[0];
        const num = typeof tag === 'string' && tag.startsWith('0x') ? parseInt(tag, 16) : Number(tag);
        return blocks.get(num) ?? null;
      }
      return null;
    }
  };

  const rpcClient: RpcClient = {
    provider: provider as unknown as ethers.JsonRpcProvider,
    sanitizedUrl: 'http://127.0.0.1:8545',
    getNetwork: async () => ({ chainId: BigInt(CHAIN_ID) } as ethers.Network),
    getBlockNumber: async () => latestBlock,
    getBlock: async (tag: string | number) => {
      if (typeof tag === 'number') {
        return (blocks.get(tag) ?? null) as unknown as ethers.Block | null;
      }
      if (tag === 'finalized') {
        return (blocks.get(Math.max(0, latestBlock - 2)) ?? null) as unknown as ethers.Block | null;
      }
      return null;
    },
    getCode: async () => '0x60806040',
    send: (method: string, params: unknown[]) => provider.send(method, params),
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
    addMedicineRegistered,
    addDefectReport,
    forkFrom,
    setLatestBlock(b: number) {
      latestBlock = b;
    },
    extendTo(b: number) {
      for (let i = latestBlock + 1; i <= b; i++) {
        blocks.set(i, {
          number: i,
          hash: makeHash(`ext-${i}`),
          parentHash: blocks.get(i - 1)!.hash,
          timestamp: BASE_TS + i * 12,
          logs: []
        });
      }
      latestBlock = b;
    }
  };
}

describe('MediTrace Phase 3C — Step 7: Resumable Blockchain Reorganization Recovery', () => {
  let mockDb: ReturnType<typeof createRecoveryMockDb>;
  let sim: ReturnType<typeof createReorgSimChain>;

  beforeEach(() => {
    mockDb = createRecoveryMockDb();
    sim = createReorgSimChain(12);
  });

  function setupActors(
    overrides: Partial<IndexerConfig> = {},
    recDeps: Partial<Parameters<typeof createRecoveryManager>[0]> = {}
  ) {
    const config = makeConfig(overrides);
    const firestoreService = createFirestoreService({ firestoreInstance: mockDb });
    const materializationEngine = createStateMaterializationEngine({
      db: mockDb,
      rpcClient: sim.rpcClient,
      contractAddress: CONTRACT_ADDRESS,
      chainId: CHAIN_ID
    });
    const orchestrator = createEventIndexer({
      config,
      rpcClient: sim.rpcClient,
      firestoreService,
      materializationEngine,
      startBlock: recDeps.startBlock ?? 0
    });
    const recovery = createRecoveryManager({
      config,
      rpcClient: sim.rpcClient,
      firestoreService,
      ...recDeps
    });
    return { config, firestoreService, materializationEngine, orchestrator, recovery };
  }

  it('1. recovers cleanly from a shallow 2-block reorg and continues Step 6 ingestion onto Fork B', async () => {
    const gtin = '08901234567890';
    sim.blocks.get(2)!.logs.push(sim.encodeRawEvent(2, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    const { medicineId: med1 } = sim.addMedicineRegistered(3, 0, 0, gtin, 'SN-1', 'BATCH-1');
    // Fork A events in blocks 6 & 7: register SN-2 and dispatch SN-1
    sim.blocks.get(6)!.logs.push(sim.encodeRawEvent(6, 0, 0, 'DistributorAuthorized', [DIST_ADDR]));
    sim.blocks.get(6)!.logs.push(sim.encodeRawEvent(6, 1, 0, 'MedicineDispatched', [med1, MFR_ADDR, DIST_ADDR]));
    const { medicineId: med2 } = sim.addMedicineRegistered(7, 0, 0, gtin, 'SN-2', 'BATCH-1');

    sim.setLatestBlock(8); // safeHead = 7
    const { orchestrator, recovery, firestoreService } = setupActors({ blockChunkSize: 10 });
    await orchestrator.runCycle();

    assert.equal(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, med1)!.status, 'Dispatched');
    assert.ok(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, med2));
    assert.equal(mockDb._getDoc(COLLECTION_BATCHES, globalBatchDocId(deriveGlobalBatchKey(gtin, 'BATCH-1')))!.unitCount, 2);

    // Reorg back to block 5; Fork B drops med2 & dispatch, only keeps ParticipantAuthorized(DIST) at block 6
    sim.forkFrom(5, 8, 'forkB');
    sim.blocks.get(6)!.logs.push(sim.encodeRawEvent(6, 0, 0, 'DistributorAuthorized', [DIST_ADDR]));

    // Trigger Step 6 next poll detecting reorg and setting status RECOVERING
    await assert.rejects(() => orchestrator.runCycle());
    const cpAfterDetect = await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS);
    assert.equal(cpAfterDetect!.status, 'RECOVERING');

    const res = await recovery.recoverIfNeeded();
    assert.equal(res.status, 'RECOVERED');
    assert.equal(res.commonAncestorBlock, 5);
    assert.equal(res.orphanedEventsCount, 3);
    assert.equal(res.deletedOrphanReceiptsCount, 3);
    assert.equal(res.checkpoint!.status, 'SYNCED');
    assert.equal(res.checkpoint!.lastIndexedBlock, 5);

    // Verify Fork A state reverted to block 5: med1 is Registered, med2 is deleted, batch unitCount = 1
    assert.equal(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, med1)!.status, 'Registered');
    assert.equal(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, med2), undefined);
    assert.equal(mockDb._getDoc(COLLECTION_PARTICIPANTS, DIST_ADDR), undefined);
    assert.equal(mockDb._getDoc(COLLECTION_BATCHES, globalBatchDocId(deriveGlobalBatchKey(gtin, 'BATCH-1')))!.unitCount, 1);

    // Step 6 continues onto Fork B seamlessly
    const cont = await orchestrator.runCycle();
    assert.equal(cont.status, 'SYNCED');
    assert.equal(cont.newIndexedBlock, 7);
    assert.ok(mockDb._getDoc(COLLECTION_PARTICIPANTS, DIST_ADDR));
    assert.equal(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, med2), undefined);
  });

  it('2. recovers deep reorg inside reorgHistoryWindow and throws DeepReorgError (HALTED) when exceeding retained window', async () => {
    sim.setLatestBlock(11); // safeHead = 10
    sim.blocks.get(2)!.logs.push(sim.encodeRawEvent(2, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));

    // Retain only blocks >= 7 (window = 3 -> chunk 1 [0..4] + chunk 2 [5..9] -> minBlockToKeep = 10 - 3 = 7)
    const { orchestrator, recovery, firestoreService } = setupActors({
      blockChunkSize: 5,
      reorgHistoryWindow: 3
    });
    await orchestrator.runCycle();

    // Reorg inside retained window (fork at 7 -> commonAncestor = 7) succeeds
    sim.forkFrom(7, 11, 'forkDeepOk');
    const okRes = await recovery.executeRecovery('deep inside window');
    assert.equal(okRes.commonAncestorBlock, 7);

    // Re-sync 7..10
    await orchestrator.runCycle();

    // Now reorg at block 4 (below earliest retained indexed block 7) -> DeepReorgError & HALTED
    sim.forkFrom(4, 11, 'forkTooDeep');
    await assert.rejects(() => recovery.executeRecovery('too deep'), DeepReorgError);

    const cp = await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS);
    assert.equal(cp!.status, 'HALTED');
  });

  it('3. resolves exact common ancestor cleanly across multiple consecutive empty blocks', async () => {
    sim.setLatestBlock(11); // safeHead = 10
    // Event only at block 1; blocks 2..10 are completely empty!
    sim.blocks.get(1)!.logs.push(sim.encodeRawEvent(1, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));

    const { orchestrator, recovery } = setupActors({ blockChunkSize: 4 });
    await orchestrator.runCycle();

    // Verify empty blocks 6..9 exist in indexed_blocks
    for (let b = 6; b <= 9; b++) {
      assert.ok(mockDb._getDoc(COLLECTION_INDEXED_BLOCKS, computeIndexedBlockId(CHAIN_ID, CONTRACT_ADDRESS, b)));
    }

    // Reorg at empty block 6 -> common ancestor must be exact empty block 6
    sim.forkFrom(6, 11, 'emptyFork');
    const res = await recovery.executeRecovery();
    assert.equal(res.commonAncestorBlock, 6);
    assert.equal(res.orphanedEventsCount, 0);
  });

  it('4. supports Fork A -> Fork B -> Fork A re-activation with canonical event promotion & payload tamper rejection', async () => {
    sim.setLatestBlock(8); // safeHead = 7
    sim.blocks.get(2)!.logs.push(sim.encodeRawEvent(2, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    const forkALogs = [
      sim.encodeRawEvent(6, 0, 0, 'DistributorAuthorized', [DIST_ADDR])
    ];
    const forkABlk6Hash = sim.blocks.get(6)!.hash;
    const forkABlk6Parent = sim.blocks.get(6)!.parentHash;
    const forkABlk6Ts = sim.blocks.get(6)!.timestamp;
    const forkABlk7Hash = sim.blocks.get(7)!.hash;
    sim.blocks.get(6)!.logs.push(...forkALogs);

    const { orchestrator, recovery, firestoreService } = setupActors({ blockChunkSize: 10 });
    await orchestrator.runCycle();

    const forkAEvents = Array.from(mockDb._getColMap(COLLECTION_BLOCKCHAIN_EVENTS).entries());
    const distEventId = forkAEvents.find(([, v]) => v.eventName === 'DistributorAuthorized')![0];

    // Switch to Fork B at ancestor 5
    sim.forkFrom(5, 8, 'forkB');
    await recovery.executeRecovery();
    assert.equal(mockDb._getDoc(COLLECTION_BLOCKCHAIN_EVENTS, distEventId)!.canonical, false);

    // Flip-flop BACK to Fork A block 6..7!
    sim.blocks.set(6, {
      number: 6,
      hash: forkABlk6Hash,
      parentHash: forkABlk6Parent,
      timestamp: forkABlk6Ts,
      logs: [...forkALogs]
    });
    sim.blocks.set(7, {
      number: 7,
      hash: forkABlk7Hash,
      parentHash: forkABlk6Hash,
      timestamp: forkABlk6Ts + 12,
      logs: []
    });
    sim.blocks.set(8, {
      number: 8,
      hash: makeHash('forkA-tip8'),
      parentHash: forkABlk7Hash,
      timestamp: forkABlk6Ts + 24,
      logs: []
    });

    const promoRes = await recovery.executeRecovery('Flip-flop back to Fork A');
    assert.equal(promoRes.promotedEventsCount, 1);
    assert.equal(mockDb._getDoc(COLLECTION_BLOCKCHAIN_EVENTS, distEventId)!.canonical, true);

    // Step 6 continuation materializes promoted event idempotently
    await orchestrator.runCycle();
    assert.ok(mockDb._getDoc(COLLECTION_PARTICIPANTS, DIST_ADDR));

    // Also verify tamper protection on promoteEventsForRecovery when re-activating Fork A
    sim.forkFrom(5, 8, 'forkC');
    await recovery.executeRecovery('switch to Fork C');
    // Restore Fork A headers but tamper stored orphaned eventName
    sim.blocks.set(6, {
      number: 6,
      hash: forkABlk6Hash,
      parentHash: forkABlk6Parent,
      timestamp: forkABlk6Ts,
      logs: [...forkALogs]
    });
    sim.blocks.set(7, {
      number: 7,
      hash: forkABlk7Hash,
      parentHash: forkABlk6Hash,
      timestamp: forkABlk6Ts + 12,
      logs: []
    });
    sim.blocks.set(8, {
      number: 8,
      hash: makeHash('forkA-tip8-tamper'),
      parentHash: forkABlk7Hash,
      timestamp: forkABlk6Ts + 24,
      logs: []
    });
    // Seed indexed_blocks for [6..7] on checkpoint's prior fork or set lastIndexedBlock=7 after running Fork C cycle:
    await assert.rejects(async () => {
      mockDb._getDoc(COLLECTION_BLOCKCHAIN_EVENTS, distEventId)!.eventName = 'DistributorRevoked';
      await recovery.executeRecovery('tamper check');
    });
    // Ensure checkpoint was halted on tamper/corruption
    const cp = await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS);
    assert.equal(cp!.status, 'HALTED');
  });

  it('5. preserves strict 4-field pagination ordering across >30 shared (blockNumber, txIndex) receipts with zero skips or duplicates', async () => {
    sim.setLatestBlock(8); // safeHead = 7
    sim.blocks.get(1)!.logs.push(sim.encodeRawEvent(1, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));

    const gtin = '08901234567891';
    const medIds: string[] = [];
    // Put 35 MedicineRegistered events sharing blockNumber=6 AND transactionIndex=0 (distinct logIndex 0..34)
    for (let i = 0; i < 35; i++) {
      const { medicineId } = sim.addMedicineRegistered(6, 0, i, gtin, `SN-TIE-${i}`, 'BATCH-TIE');
      medIds.push(medicineId);
    }

    const { orchestrator, recovery } = setupActors({ blockChunkSize: 10 });
    await orchestrator.runCycle();

    // Fork at block 5 -> 35 receipts in 1 block & txIndex > DISCOVERY_PAGE_SIZE (30)
    sim.forkFrom(5, 8, 'tieFork');
    const res = await recovery.executeRecovery();
    assert.equal(res.orphanedEventsCount, 35);
    assert.equal(res.deletedOrphanReceiptsCount, 35);

    // All 35 units and both batches (all created only in block 6) must be deleted cleanly!
    for (const id of medIds) {
      assert.equal(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, id), undefined);
    }
    assert.equal(mockDb._getDoc(COLLECTION_BATCHES, globalBatchDocId(deriveGlobalBatchKey(gtin, 'BATCH-TIE'))), undefined);
  });

  it('6. handles atomic discovery crashes safely without duplicating work_items or totalWorkItems', async () => {
    sim.setLatestBlock(8);
    sim.blocks.get(1)!.logs.push(sim.encodeRawEvent(1, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    const gtin = '08901234567892';
    for (let i = 0; i < 35; i++) {
      sim.addMedicineRegistered(6, 0, i, gtin, `SN-DISC-${i}`, 'BATCH-DISC');
    }

    const { orchestrator } = setupActors({ blockChunkSize: 10 });
    await orchestrator.runCycle();
    sim.forkFrom(5, 8, 'discCrash');

    // Crash Worker 1 right before Discovery Page 1 (after Page 0 of 30 receipts committed)
    let injected = false;
    const { recovery: worker1 } = setupActors(
      { blockChunkSize: 10 },
      {
        workerId: 'w1',
        hooks: {
          beforeDiscoveryPage(pageIdx) {
            if (pageIdx === 1 && !injected) {
              injected = true;
              throw new Error('SIMULATED_DISCOVERY_CRASH');
            }
          }
        }
      }
    );

    await assert.rejects(() => worker1.executeRecovery(), /SIMULATED_DISCOVERY_CRASH/);

    // Worker 2 resumes after expired lease or takeover (use same clock advance)
    let fakeNow = Date.now() + 120_000;
    const { recovery: worker2 } = setupActors(
      { blockChunkSize: 10 },
      { workerId: 'w2', nowMs: () => fakeNow }
    );
    const res = await worker2.recoverIfNeeded();
    assert.equal(res.status, 'RECOVERED');

    // Total unique work items = 35 units + 1 MFR batch + 1 GLOBAL batch = 37 (no double count!)
    const jobs = Array.from(mockDb._getColMap(COLLECTION_RECOVERY_JOBS).values());
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.totalWorkItems, 37);
    assert.equal(jobs[0]!.completedWorkItems, 37);
  });

  it('7. enforces MAX_ATOMIC_SWAP_ENTITIES <= 60 transaction write budget across > 60 affected entities', async () => {
    sim.setLatestBlock(8);
    sim.blocks.get(1)!.logs.push(sim.encodeRawEvent(1, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    // 70 distinct medicine units in block 6 + 2 batch docs = 72 affected entities (> 60 limit)
    const gtin = '08901234567893';
    for (let i = 0; i < 70; i++) {
      sim.addMedicineRegistered(6, i, 0, gtin, `SN-BUDGET-${i}`, 'BATCH-BUDGET');
    }

    const { orchestrator } = setupActors({ blockChunkSize: 10 });
    await orchestrator.runCycle();
    sim.forkFrom(5, 8, 'budgetFork');

    const batchSizes: number[] = [];
    const { recovery } = setupActors(
      { blockChunkSize: 10 },
      {
        hooks: {
          beforeCommitSwapBatch(_idx, keys) {
            batchSizes.push(keys.length);
          }
        }
      }
    );

    mockDb._resetCounters();
    const res = await recovery.executeRecovery();
    assert.equal(res.status, 'RECOVERED');
    // 72 entities must split into at least 2 swap batches, each <= 60!
    assert.ok(batchSizes.length >= 2);
    assert.ok(batchSizes.every((len) => len <= MAX_ATOMIC_SWAP_ENTITIES));
    // Firestore max writes per tx must stay well under 250!
    assert.ok(mockDb._getMaxTxWrites() <= 200);
  });

  it('8. reconstructs a >150-unit single batch accurately across multiple STAGING_RECEIPT_PAGE_SIZE (100) pages', async () => {
    sim.setLatestBlock(12); // safeHead = 11
    sim.blocks.get(1)!.logs.push(sim.encodeRawEvent(1, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    const gtin = '08901234567894';
    // Register 155 canonical units across blocks 2..4 (surviving <= ancestor 7)
    for (let i = 0; i < 155; i++) {
      const blk = 2 + Math.floor(i / 55);
      const txIdx = i % 55;
      sim.addMedicineRegistered(blk, txIdx, 0, gtin, `SN-LARGE-${i}`, 'BATCH-LARGE');
    }
    // Also register 5 orphaned units in block 9 (> ancestor 7) + lift quarantine in 9
    for (let i = 155; i < 160; i++) {
      sim.addMedicineRegistered(9, i - 155, 0, gtin, `SN-LARGE-${i}`, 'BATCH-LARGE');
    }

    const { orchestrator, recovery } = setupActors({ blockChunkSize: 12 });
    await orchestrator.runCycle();

    const mfrDocId = mfrBatchDocId(deriveMfrBatchKey(MFR_ADDR, gtin, 'BATCH-LARGE'));
    assert.equal(mockDb._getDoc(COLLECTION_BATCHES, mfrDocId)!.unitCount, 160);

    sim.forkFrom(7, 12, 'largeFork');
    const res = await recovery.executeRecovery();
    assert.equal(res.commonAncestorBlock, 7);
    assert.equal(mockDb._getDoc(COLLECTION_BATCHES, mfrDocId)!.unitCount, 155);
    assert.equal(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, deriveMedicineId(gtin, 'SN-LARGE-154'))!.status, 'Registered');
    assert.equal(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, deriveMedicineId(gtin, 'SN-LARGE-155')), undefined);
  });

  it('9. computes exact unitCount & MFR/GLOBAL defectReportCount while ignoring unmaterialized events', async () => {
    sim.setLatestBlock(10); // safeHead = 9
    sim.blocks.get(1)!.logs.push(sim.encodeRawEvent(1, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    const gtin = '08901234567895';
    const batch = 'BATCH-CNT';

    sim.addMedicineRegistered(2, 0, 0, gtin, 'SN-C1', batch);
    sim.addMedicineRegistered(2, 1, 0, gtin, 'SN-C2', batch);
    sim.addDefectReport(3, 0, 0, MFR_ADDR, gtin, batch, 'crack', 'ipfs://ev1');
    const def2 = sim.addDefectReport(8, 0, 0, MFR_ADDR, gtin, batch, 'seal', 'ipfs://ev2');

    const { orchestrator, recovery, firestoreService } = setupActors({ blockChunkSize: 10 });
    await orchestrator.runCycle();

    // Add an UNMATERIALIZED MedicineRegistered & DefectReported event directly to blockchain_events at block 3 (no receipt!)
    const unmatMed = deriveMedicineId(gtin, 'SN-UNMAT');
    await firestoreService.saveEvents(
      [
        {
          eventId: `31337_${CONTRACT_ADDRESS}_${sim.blocks.get(3)!.hash}_${makeHash('unmat-reg')}_9`,
          eventName: 'MedicineRegistered',
          signature: 'MedicineRegistered(bytes32,string,string,address)',
          topic0: iface.getEvent('MedicineRegistered')!.topicHash,
          chainId: CHAIN_ID,
          contractAddress: CONTRACT_ADDRESS,
          blockHash: sim.blocks.get(3)!.hash,
          blockNumber: 3,
          transactionHash: makeHash('unmat-reg'),
          transactionIndex: 9,
          logIndex: 9,
          args: { medicineId: unmatMed, gtin, serialNumber: 'SN-UNMAT', manufacturer: MFR_ADDR },
          indexedParams: { medicineId: unmatMed, manufacturer: MFR_ADDR },
          nonIndexedParams: { gtin, serialNumber: 'SN-UNMAT' },
          entityKeys: [unmatMed]
        }
      ],
      sim.blocks.get(3)!.timestamp
    );

    const mfrKey = deriveMfrBatchKey(MFR_ADDR, gtin, batch);
    const mfrDocId = mfrBatchDocId(mfrKey);
    const globalDocId = globalBatchDocId(deriveGlobalBatchKey(gtin, batch));

    sim.forkFrom(5, 10, 'cntFork');
    await recovery.executeRecovery();

    // Surviving at <= 5: 2 registered units (unmaterialized excluded!), 1 defect report on MFR (0 on GLOBAL!)
    assert.equal(mockDb._getDoc(COLLECTION_BATCHES, mfrDocId)!.unitCount, 2);
    assert.equal(mockDb._getDoc(COLLECTION_BATCHES, mfrDocId)!.defectReportCount, 1);
    assert.equal(mockDb._getDoc(COLLECTION_BATCHES, globalDocId)!.unitCount, 2);
    assert.equal(mockDb._getDoc(COLLECTION_BATCHES, globalDocId)!.defectReportCount, 0);

    // Orphaned defect_report document from block 8 must be deleted!
    const orphanDefEventId = `${CHAIN_ID}_${CONTRACT_ADDRESS}_${sim.blocks.get(8) === undefined ? makeHash('canon-8') : ''}`;
    assert.equal(orphanDefEventId.length > 0, true);
    const remainingDefects = Array.from(mockDb._getColMap(COLLECTION_DEFECT_REPORTS).values());
    assert.equal(remainingDefects.length, 1);
    assert.notEqual(def2.transactionHash, remainingDefects[0]!.transactionHash);
  });

  it('10. restores exact dual-role Participant order across re-authorizations and revocations', async () => {
    sim.setLatestBlock(10);
    // Below ancestor 5: MFR authorized(2), DIST authorized(2), MFR revoked(3), MFR re-authorized(4) -> {MFR: true, DIST: true}
    sim.blocks.get(2)!.logs.push(sim.encodeRawEvent(2, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    sim.blocks.get(2)!.logs.push(sim.encodeRawEvent(2, 1, 0, 'DistributorAuthorized', [MFR_ADDR]));
    sim.blocks.get(3)!.logs.push(sim.encodeRawEvent(3, 0, 0, 'ManufacturerRevoked', [MFR_ADDR]));
    sim.blocks.get(4)!.logs.push(sim.encodeRawEvent(4, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    // Above ancestor 5: MFR revoked(7), DIST revoked(8) -> reverted during recovery
    sim.blocks.get(7)!.logs.push(sim.encodeRawEvent(7, 0, 0, 'ManufacturerRevoked', [MFR_ADDR]));
    sim.blocks.get(8)!.logs.push(sim.encodeRawEvent(8, 0, 0, 'DistributorRevoked', [MFR_ADDR]));

    const { orchestrator, recovery } = setupActors({ blockChunkSize: 10 });
    await orchestrator.runCycle();
    assert.deepEqual(mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR)!.roles, []);

    sim.forkFrom(5, 10, 'partFork');
    await recovery.executeRecovery();

    const p = mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR)!;
    assert.equal(p.isManufacturer, true);
    assert.equal(p.isDistributor, true);
    assert.deepEqual(p.roles, ['DISTRIBUTOR', 'MANUFACTURER']);
  });

  it('11. fences stale recovery workers and enforces exclusive unexpired recovery leases', async () => {
    sim.setLatestBlock(8);
    sim.blocks.get(2)!.logs.push(sim.encodeRawEvent(2, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    sim.blocks.get(6)!.logs.push(sim.encodeRawEvent(6, 0, 0, 'DistributorAuthorized', [DIST_ADDR]));

    const { orchestrator, firestoreService } = setupActors({ blockChunkSize: 10 });
    await orchestrator.runCycle();
    sim.forkFrom(5, 8, 'leaseFork');

    let now = 1_000_000;
    const { recovery: w1 } = setupActors(
      { blockChunkSize: 10 },
      {
        workerId: 'worker-1',
        leaseDurationMs: 30_000,
        safetyMarginMs: 5_000,
        nowMs: () => now,
        hooks: {
          async afterPhaseTransition(phase) {
            if (phase === 'DISCOVERING_WORK') {
              // While w1 holds active lease at t=1_005_000, w2 MUST be rejected!
              now = 1_005_000;
              const { recovery: w2 } = setupActors(
                { blockChunkSize: 10 },
                { workerId: 'worker-2', leaseDurationMs: 30_000, safetyMarginMs: 5_000, nowMs: () => now }
              );
              await assert.rejects(() => w2.recoverIfNeeded(), StaleRecoveryLeaseError);

              // Advance clock past w1 expiry (1_035_000): w2 takes over and completes!
              now = 1_035_000;
              const res2 = await w2.recoverIfNeeded();
              assert.equal(res2.status, 'RECOVERED');
            }
          }
        }
      }
    );

    // w1 resumes into DELETING/STAGING after hook returns with expired/lost lease -> fenced!
    await assert.rejects(() => w1.executeRecovery(), RecoveryLeaseLostError);
    const cp = await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS);
    assert.equal(cp!.status, 'SYNCED');
    assert.equal(mockDb._getDoc(COLLECTION_PARTICIPANTS, DIST_ADDR), undefined);
  });

  it('12. survives injected crashes across EVERY recovery phase and resumes cleanly to identical state', async () => {
    const phases: RecoveryPhase[] = [
      'ORPHANING_EVENTS',
      'DISCOVERING_WORK',
      'STAGING_ENTITIES',
      'COMMITTING_ENTITIES',
      'DELETING_ORPHAN_RECEIPTS',
      'PROMOTING_CANONICAL',
      'COMPLETING'
    ];

    for (const failPhase of phases) {
      mockDb = createRecoveryMockDb();
      sim = createReorgSimChain(8);
      const gtin = '08901234567896';
      sim.blocks.get(2)!.logs.push(sim.encodeRawEvent(2, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
      const { medicineId: m1 } = sim.addMedicineRegistered(3, 0, 0, gtin, 'SN-CRASH', 'BATCH-CRASH');
      sim.blocks.get(6)!.logs.push(sim.encodeRawEvent(6, 0, 0, 'MedicineDispatched', [m1, MFR_ADDR, DIST_ADDR]));

      const { orchestrator } = setupActors({ blockChunkSize: 10 });
      await orchestrator.runCycle();
      sim.forkFrom(5, 8, `crashFork-${failPhase}`);

      let clock = 2_000_000;
      const { recovery: crashWorker } = setupActors(
        { blockChunkSize: 10 },
        {
          workerId: 'crasher',
          nowMs: () => clock,
          hooks: {
            afterPhaseTransition(phase) {
              if (phase === failPhase) {
                throw new Error(`CRASH_AT_${failPhase}`);
              }
            },
            beforeCompletingCommit() {
              if (failPhase === 'COMPLETING') {
                throw new Error('CRASH_AT_COMPLETING');
              }
            }
          }
        }
      );

      await assert.rejects(() => crashWorker.executeRecovery(), new RegExp(`CRASH_AT_${failPhase}`));

      // Resume with Worker 2 after lease expiration
      clock += 120_000;
      const { recovery: resumeWorker, firestoreService } = setupActors(
        { blockChunkSize: 10 },
        { workerId: 'resumer', nowMs: () => clock }
      );
      const res = await resumeWorker.recoverIfNeeded();
      assert.equal(res.status, 'RECOVERED');
      assert.equal(mockDb._getDoc(COLLECTION_MEDICINE_UNITS, m1)!.status, 'Registered');
      const cp = await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS);
      assert.equal(cp!.status, 'SYNCED');
      assert.equal(cp!.activeRecoveryJobId, null);
    }
  });

  it('13. keeps checkpoint status strictly RECOVERING across every intermediate phase before final COMPLETING swap', async () => {
    sim.setLatestBlock(8);
    sim.blocks.get(2)!.logs.push(sim.encodeRawEvent(2, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    sim.blocks.get(6)!.logs.push(sim.encodeRawEvent(6, 0, 0, 'DistributorAuthorized', [DIST_ADDR]));

    const { orchestrator, firestoreService } = setupActors({ blockChunkSize: 10 });
    await orchestrator.runCycle();
    sim.forkFrom(5, 8, 'gatingFork');

    const observedStatuses: Array<{ phase: string; status: string }> = [];
    const { recovery } = setupActors(
      { blockChunkSize: 10 },
      {
        hooks: {
          async afterPhaseTransition(phase) {
            const cp = await firestoreService.getCheckpoint(CHAIN_ID, CONTRACT_ADDRESS);
            observedStatuses.push({ phase, status: cp!.status });
          }
        }
      }
    );

    const res = await recovery.executeRecovery();
    assert.equal(res.checkpoint!.status, 'SYNCED');
    assert.ok(observedStatuses.length >= 5);
    assert.ok(observedStatuses.every((s) => s.status === 'RECOVERING'));
  });

  it('14. handles cold-start boundary handoff (startBlock > 0), immutable transfer_authorizations cleanup, and Step 6 continuation', async () => {
    sim = createReorgSimChain(15);
    sim.setLatestBlock(13); // safeHead = 12
    const authNonce = '42';
    // Event at startBlock=10 and TransferAuthorizationUsed at block 11
    sim.blocks.get(10)!.logs.push(sim.encodeRawEvent(10, 0, 0, 'ManufacturerAuthorized', [MFR_ADDR]));
    sim.blocks.get(11)!.logs.push(
      sim.encodeRawEvent(11, 0, 0, 'TransferAuthorizationUsed', [MFR_ADDR, DIST_ADDR, authNonce])
    );

    const { orchestrator, recovery } = setupActors({ blockChunkSize: 10 }, { startBlock: 10 });
    await orchestrator.runCycle();
    assert.ok(
      mockDb._getDoc(COLLECTION_TRANSFER_AUTHORIZATIONS, transferAuthorizationDocId(MFR_ADDR, authNonce))
    );

    // Reorg all the way back to pre-start anchor block 9 (startBlock - 1)!
    sim.forkFrom(9, 13, 'coldHandoffFork');
    sim.blocks.get(11)!.logs.push(sim.encodeRawEvent(11, 0, 0, 'DistributorAuthorized', [DIST_ADDR]));

    const res = await recovery.executeRecovery();
    assert.equal(res.commonAncestorBlock, 9);
    // Warm checkpoint rolled back below startBlock=10 preserves cold-start handoff
    assert.equal(res.checkpoint!.hasIndexedBlocks, false);
    assert.equal(res.checkpoint!.coldStartBlock, 10);
    assert.equal(res.checkpoint!.lastIndexedBlock, 9);
    assert.equal(res.checkpoint!.status, 'SYNCED');

    // Both ManufacturerAuthorized(10) and immutable TransferAuthorizationUsed(11) deleted cleanly
    assert.equal(mockDb._getDoc(COLLECTION_PARTICIPANTS, MFR_ADDR), undefined);
    assert.equal(
      mockDb._getDoc(COLLECTION_TRANSFER_AUTHORIZATIONS, transferAuthorizationDocId(MFR_ADDR, authNonce)),
      undefined
    );

    // Step 6 runs cleanly from cold-start handoff [10..12] onto Fork B
    const step6Res = await orchestrator.runCycle();
    assert.equal(step6Res.status, 'SYNCED');
    assert.equal(step6Res.newIndexedBlock, 12);
    assert.ok(mockDb._getDoc(COLLECTION_PARTICIPANTS, DIST_ADDR));
  });

  it('15. recoverIfNeeded() is a zero-write idempotent NO_RECOVERY_NEEDED when SYNCED', async () => {
    sim.setLatestBlock(6);
    const { orchestrator, recovery } = setupActors({ blockChunkSize: 10 });
    await orchestrator.runCycle();

    mockDb._resetCounters();
    const res = await recovery.recoverIfNeeded();
    assert.equal(res.status, 'NO_RECOVERY_NEEDED');
    assert.equal(res.checkpoint!.status, 'SYNCED');
    assert.equal(mockDb._getTotalWrites(), 0);
  });
});
