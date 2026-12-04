/**
 * Phase 5 backend integration: transient Firestore classification,
 * medicine_lookup read model, verification resolver and operator resume.
 * Hermetic: in-memory Firestore and a mock RPC provider.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { Timestamp } from 'firebase-admin/firestore';
import { EVENT_TOPIC_HASHES, type MediTraceEventName } from '../src/contracts/index.js';
import { computeEventId, type DecodedEvent } from '../src/events/index.js';
import {
  COLLECTION_INDEXER_CHECKPOINTS,
  computeCheckpointId,
  createFirestoreService,
  FirestoreError,
  isTransientFirestoreError
} from '../src/firestore/index.js';
import { resumeHaltedCheckpoint } from '../src/indexing/index.js';
import {
  COLLECTION_MEDICINE_UNITS,
  createStateMaterializationEngine,
  deriveMedicineId,
  deriveMfrBatchKey,
  MEDITRACE_STEP5_INTERFACE,
  validateMedicineUnitDocument
} from '../src/materialization/index.js';
import {
  backfillMedicineLookup,
  COLLECTION_MEDICINE_LOOKUP,
  COLLECTION_PRODUCT_CATALOG,
  createReadModelProjector,
  hasValidGtinCheckDigit,
  medicineLookupId,
  normalizeGtin,
  resolveMedicineVerification,
  upsertMedicineLookup
} from '../src/readModel/index.js';
import type { RpcClient } from '../src/rpc/index.js';
import { createMockFirestore, type MockFirestore } from './helpers/mockFirestore.js';

const CHAIN_ID = 31337;
const CONTRACT = '0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9';
const MFR = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const SCOPE = { chainId: CHAIN_ID, contractAddress: CONTRACT };
const GTIN13 = '8901234567890';
const GTIN14 = '0' + GTIN13;
const BATCH = 'B-2029';
const EXPIRY = '2029-12-31';
const BASE_TS = 1780000000;

interface ChainUnit {
  gtin: string;
  serialNumber: string;
}

/** Mock RPC whose getMedicine answers for whatever unit is asked about. */
function createRpc(): RpcClient {
  const provider = {
    async call(req: { data?: string }) {
      const [gtin, serialNumber] = MEDITRACE_STEP5_INTERFACE.decodeFunctionData('getMedicine', req.data!);
      return MEDITRACE_STEP5_INTERFACE.encodeFunctionResult('getMedicine', [
        {
          gtin,
          serialNumber,
          batchNumber: BATCH,
          expiryDate: EXPIRY,
          status: 1n,
          registeredBy: MFR,
          dispatchedTo: ethers.ZeroAddress,
          registeredAt: BigInt(BASE_TS),
          dispatchedAt: 0n,
          receivedAt: 0n
        }
      ]);
    },
    async getTransaction() {
      return null;
    },
    async getTransactionReceipt() {
      return null;
    }
  };
  return {
    provider: provider as unknown as ethers.JsonRpcProvider,
    sanitizedUrl: 'http://127.0.0.1:8545',
    getNetwork: async () => ({ chainId: BigInt(CHAIN_ID) }) as ethers.Network,
    getBlockNumber: async () => 100,
    getBlock: async () => null,
    getCode: async () => '0x1234',
    send: async () => null,
    validateConnection: async () => {
      throw new Error('not used');
    }
  } as unknown as RpcClient;
}

let seq = 0;
function makeEvent<N extends MediTraceEventName>(
  eventName: N,
  args: DecodedEvent<N>['args'],
  blockNumber: number
): DecodedEvent<N> {
  seq++;
  const blockHash = '0x' + (blockNumber * 1000 + seq).toString(16).padStart(64, 'b');
  const transactionHash = '0x' + (blockNumber * 1000 + seq).toString(16).padStart(64, 'c');
  return {
    eventId: computeEventId(CHAIN_ID, CONTRACT, blockHash, transactionHash, 0),
    eventName,
    signature: `${eventName}(...)`,
    topic0: EVENT_TOPIC_HASHES[eventName].toLowerCase(),
    chainId: CHAIN_ID,
    contractAddress: CONTRACT,
    blockHash,
    blockNumber,
    transactionHash,
    transactionIndex: 0,
    logIndex: 0,
    args,
    indexedParams: {},
    nonIndexedParams: {},
    entityKeys: []
  };
}

async function register(db: MockFirestore, unit: ChainUnit, blockNumber = 100) {
  const engine = createStateMaterializationEngine({ db, rpcClient: createRpc(), contractAddress: CONTRACT, chainId: CHAIN_ID });
  const event = makeEvent(
    'MedicineRegistered',
    {
      medicineId: deriveMedicineId(unit.gtin, unit.serialNumber),
      gtin: unit.gtin,
      serialNumber: unit.serialNumber,
      manufacturer: MFR
    },
    blockNumber
  );
  await engine.materializeEvent(event, BASE_TS);
  await createReadModelProjector(db, SCOPE)(event);
  return event;
}

function setCheckpoint(db: MockFirestore, status: string, lastIndexedBlock = 100) {
  db._setDoc(COLLECTION_INDEXER_CHECKPOINTS, computeCheckpointId(CHAIN_ID, CONTRACT), {
    chainId: CHAIN_ID,
    contractAddress: CONTRACT,
    lastIndexedBlock,
    lastIndexedBlockHash: '0x' + 'a'.repeat(64),
    lastFinalizedBlock: lastIndexedBlock,
    checkpointTimestamp: Timestamp.fromMillis(BASE_TS * 1000),
    status,
    activeRecoveryJobId: null,
    consecutiveRpcErrors: 4,
    version: 7,
    updatedAt: Timestamp.now(),
    leaseOwnerId: 'dead-worker',
    leaseExpiresAt: Timestamp.fromMillis(1)
  });
}

const NOW_BEFORE_EXPIRY = Date.UTC(2027, 0, 1) / 1000;
const NOW_AFTER_EXPIRY = Date.UTC(2030, 0, 2) / 1000;

describe('Phase 5: transient Firestore error classification', () => {
  it('treats UNAVAILABLE, DEADLINE_EXCEEDED, ABORTED and RESOURCE_EXHAUSTED as transient', () => {
    for (const code of [14, 4, 10, 8, 'unavailable', 'DEADLINE_EXCEEDED', 'aborted']) {
      assert.equal(isTransientFirestoreError(Object.assign(new Error('x'), { code })), true, String(code));
    }
  });

  it('finds the transient cause inside wrapped errors', () => {
    const cause = Object.assign(new Error('14 UNAVAILABLE'), { code: 14 });
    assert.equal(isTransientFirestoreError(new FirestoreError('Failed to save events', cause)), true);
  });

  it('treats permission, validation and unknown errors as non-transient', () => {
    for (const code of [7, 3, 5, 'permission-denied', undefined]) {
      assert.equal(isTransientFirestoreError(Object.assign(new Error('x'), { code })), false, String(code));
    }
    assert.equal(isTransientFirestoreError(null), false);
    assert.equal(isTransientFirestoreError('UNAVAILABLE'), false);
  });

  it('does not loop forever on a cyclic cause chain', () => {
    const a = new Error('a') as Error & { cause?: unknown };
    a.cause = a;
    assert.equal(isTransientFirestoreError(a), false);
  });
});

describe('Phase 5: GTIN normalization and scan keys', () => {
  it('normalizes GTIN-8/12/13/14 to 14 digits and rejects anything else', () => {
    assert.equal(normalizeGtin(GTIN13), GTIN14);
    assert.equal(normalizeGtin(GTIN14), GTIN14);
    assert.equal(normalizeGtin('12345670'), '00000012345670');
    assert.equal(normalizeGtin('012345678905'), '00012345678905');
    assert.equal(normalizeGtin(' ' + GTIN13 + ' '), GTIN14);
    for (const bad of ['', '123', '89012345678901234', '89012345678A4', '-890123456789']) {
      assert.equal(normalizeGtin(bad), null, bad);
    }
  });

  it('validates GS1 check digits', () => {
    assert.equal(hasValidGtinCheckDigit(GTIN14), true);
    assert.equal(hasValidGtinCheckDigit('08901234567894'), false);
    assert.equal(hasValidGtinCheckDigit('123'), false);
  });

  it('maps 13- and 14-digit forms of the same GTIN to one scan key and encodes the serial', () => {
    assert.equal(medicineLookupId(GTIN13, 'SN/1 2'), medicineLookupId(GTIN14, 'SN/1 2'));
    assert.equal(medicineLookupId(GTIN13, 'SN/1 2'), `${GTIN14}_SN%2F1%202`);
    assert.equal(medicineLookupId(GTIN13, ''), null);
    assert.equal(medicineLookupId('abc', 'SN1'), null);
  });
});

describe('Phase 5: medicine_lookup projection and backfill', () => {
  let db: MockFirestore;
  beforeEach(() => {
    db = createMockFirestore();
    setCheckpoint(db, 'SYNCED');
  });

  it('projects a registered unit and is idempotent on replay', async () => {
    const event = await register(db, { gtin: GTIN13, serialNumber: 'SN1' });
    const id = medicineLookupId(GTIN13, 'SN1')!;
    const first = db._getDoc(COLLECTION_MEDICINE_LOOKUP, id)!;
    assert.equal(first.medicineId, deriveMedicineId(GTIN13, 'SN1'));
    assert.equal(first.chainGtin, GTIN13);
    assert.equal(first.gtin14, GTIN14);
    assert.equal(first.ambiguous, false);
    assert.equal(first.contractAddress, CONTRACT);

    await createReadModelProjector(db, SCOPE)(event);
    assert.deepEqual(db._getDoc(COLLECTION_MEDICINE_LOOKUP, id), first);
  });

  it('ignores events other than MedicineRegistered', async () => {
    const event = makeEvent('ManufacturerAuthorized', { account: MFR } as never, 1);
    await createReadModelProjector(db, SCOPE)(event);
    assert.equal(db._getColMap(COLLECTION_MEDICINE_LOOKUP).size, 0);
  });

  it('marks the scan key ambiguous when 13- and 14-digit registrations collide', async () => {
    await register(db, { gtin: GTIN13, serialNumber: 'SN1' }, 100);
    await register(db, { gtin: GTIN14, serialNumber: 'SN1' }, 101);
    const doc = db._getDoc(COLLECTION_MEDICINE_LOOKUP, medicineLookupId(GTIN13, 'SN1')!)!;
    assert.equal(doc.ambiguous, true);
    assert.deepEqual(
      (doc.medicineIds as string[]).slice().sort(),
      [deriveMedicineId(GTIN13, 'SN1'), deriveMedicineId(GTIN14, 'SN1')].sort()
    );
  });

  it('backfills units materialized before the index existed, without duplicates', async () => {
    await register(db, { gtin: GTIN13, serialNumber: 'SN1' });
    await register(db, { gtin: GTIN13, serialNumber: 'SN2' }, 101);
    db._getColMap(COLLECTION_MEDICINE_LOOKUP).clear();

    assert.deepEqual(await backfillMedicineLookup(db, SCOPE), { scanned: 2, created: 2, ambiguous: 0, skipped: 0 });
    assert.deepEqual(await backfillMedicineLookup(db, SCOPE), { scanned: 2, created: 0, ambiguous: 0, skipped: 0 });
    assert.equal(db._getColMap(COLLECTION_MEDICINE_LOOKUP).size, 2);
  });

  it('skips units whose on-chain GTIN is not a GTIN', async () => {
    await register(db, { gtin: 'NOT-A-GTIN', serialNumber: 'SN1' });
    const unit = validateMedicineUnitDocument(
      db._getDoc(COLLECTION_MEDICINE_UNITS, deriveMedicineId('NOT-A-GTIN', 'SN1')),
      deriveMedicineId('NOT-A-GTIN', 'SN1')
    );
    assert.equal(await upsertMedicineLookup(db, unit, SCOPE), 'NOT_A_GTIN');
    assert.equal(db._getColMap(COLLECTION_MEDICINE_LOOKUP).size, 0);
  });
});

describe('Phase 5: verification resolver', () => {
  let db: MockFirestore;
  beforeEach(() => {
    db = createMockFirestore();
    setCheckpoint(db, 'SYNCED');
  });

  it('resolves a 14-digit scan of a 13-digit registration as REGISTERED and safe', async () => {
    await register(db, { gtin: GTIN13, serialNumber: 'SN1' });
    db._setDoc(COLLECTION_PRODUCT_CATALOG, GTIN13, { name: 'Paracetamol', status: 'Genuine' });

    const r = await resolveMedicineVerification(db, { gtin: GTIN14, serialNumber: 'SN1', nowSec: NOW_BEFORE_EXPIRY }, SCOPE);
    assert.equal(r.verdict, 'REGISTERED');
    assert.equal(r.medicineId, deriveMedicineId(GTIN13, 'SN1'));
    assert.equal(r.lifecycle?.status, 'Registered');
    assert.equal(r.lifecycle?.batchNumber, BATCH);
    assert.deepEqual(r.safety, { status: 'NORMAL', isSafe: true, reason: '' });
    assert.equal(r.product?.name, 'Paracetamol');
    assert.deepEqual(r.conflicts, []);
    assert.equal(r.indexer.degraded, false);
    assert.equal(r.indexer.lastIndexedBlock, 100);
  });

  it('never treats the catalog status as authenticity', async () => {
    db._setDoc(COLLECTION_PRODUCT_CATALOG, GTIN13, { name: 'Paracetamol', status: 'Genuine' });
    const r = await resolveMedicineVerification(db, { gtin: GTIN13, serialNumber: 'FAKE', nowSec: NOW_BEFORE_EXPIRY }, SCOPE);
    assert.equal(r.verdict, 'NOT_REGISTERED');
    assert.equal(r.safety, null);
    assert.equal(r.product?.name, 'Paracetamol');
  });

  it('rejects unusable input', async () => {
    const r = await resolveMedicineVerification(db, { gtin: '12AB', serialNumber: 'SN1' }, SCOPE);
    assert.equal(r.verdict, 'INVALID_INPUT');
  });

  it('reports expiry at evaluation time', async () => {
    await register(db, { gtin: GTIN13, serialNumber: 'SN1' });
    const r = await resolveMedicineVerification(db, { gtin: GTIN13, serialNumber: 'SN1', nowSec: NOW_AFTER_EXPIRY }, SCOPE);
    assert.equal(r.verdict, 'REGISTERED');
    assert.equal(r.safety?.status, 'EXPIRED');
    assert.equal(r.safety?.isSafe, false);
  });

  it('applies a manufacturer batch quarantine to the unit', async () => {
    await register(db, { gtin: GTIN13, serialNumber: 'SN1' });
    const engine = createStateMaterializationEngine({ db, rpcClient: createRpc(), contractAddress: CONTRACT, chainId: CHAIN_ID });
    await engine.materializeEvent(
      makeEvent(
        'MfrBatchQuarantined',
        {
          mfrBatchKey: deriveMfrBatchKey(MFR, GTIN13, BATCH),
          manufacturer: MFR,
          gtin: GTIN13,
          batchNumber: BATCH,
          reason: 'Cold chain alert',
          initiator: MFR,
          timestamp: String(BASE_TS + 10)
        },
        110
      ),
      BASE_TS + 10
    );
    const r = await resolveMedicineVerification(db, { gtin: GTIN14, serialNumber: 'SN1', nowSec: NOW_BEFORE_EXPIRY }, SCOPE);
    assert.equal(r.safety?.status, 'QUARANTINED');
    assert.equal(r.safety?.isSafe, false);
    assert.equal(r.safety?.reason, 'Cold chain alert');
  });

  it('does not report safe when a batch document is missing', async () => {
    await register(db, { gtin: GTIN13, serialNumber: 'SN1' });
    db._getColMap('batches').clear();
    const r = await resolveMedicineVerification(db, { gtin: GTIN13, serialNumber: 'SN1', nowSec: NOW_BEFORE_EXPIRY }, SCOPE);
    assert.equal(r.verdict, 'REGISTERED');
    assert.equal(r.safety, null);
    assert.ok(r.conflicts.some((c) => c.includes('batch document')));
  });

  it('returns AMBIGUOUS for colliding registrations', async () => {
    await register(db, { gtin: GTIN13, serialNumber: 'SN1' }, 100);
    await register(db, { gtin: GTIN14, serialNumber: 'SN1' }, 101);
    const r = await resolveMedicineVerification(db, { gtin: GTIN14, serialNumber: 'SN1' }, SCOPE);
    assert.equal(r.verdict, 'AMBIGUOUS');
    assert.equal(r.safety, null);
  });

  it('treats a lookup whose unit is gone (reorganized away) as NOT_REGISTERED', async () => {
    await register(db, { gtin: GTIN13, serialNumber: 'SN1' });
    db._getColMap(COLLECTION_MEDICINE_UNITS).clear();
    const r = await resolveMedicineVerification(db, { gtin: GTIN13, serialNumber: 'SN1' }, SCOPE);
    assert.equal(r.verdict, 'NOT_REGISTERED');
    assert.equal(r.conflicts.length, 1);
  });

  it('ignores lookups that belong to another deployment', async () => {
    await register(db, { gtin: GTIN13, serialNumber: 'SN1' });
    const other = { chainId: CHAIN_ID, contractAddress: '0x' + '1'.repeat(40) };
    const r = await resolveMedicineVerification(db, { gtin: GTIN13, serialNumber: 'SN1' }, other);
    assert.equal(r.verdict, 'NOT_REGISTERED');
  });

  it('reports catalog batch and expiry disagreements, keeping on-chain values', async () => {
    await register(db, { gtin: GTIN13, serialNumber: 'SN1' });
    db._setDoc(COLLECTION_PRODUCT_CATALOG, GTIN13, { batchNumber: 'OTHER', expiryDate: EXPIRY });
    const r = await resolveMedicineVerification(db, { gtin: GTIN13, serialNumber: 'SN1', nowSec: NOW_BEFORE_EXPIRY }, SCOPE);
    assert.equal(r.lifecycle?.batchNumber, BATCH);
    assert.equal(r.conflicts.length, 1);
    assert.match(r.conflicts[0]!, /batchNumber/);
  });

  it('flags degraded freshness when the indexer is HALTED or has no checkpoint', async () => {
    await register(db, { gtin: GTIN13, serialNumber: 'SN1' });
    setCheckpoint(db, 'HALTED');
    let r = await resolveMedicineVerification(db, { gtin: GTIN13, serialNumber: 'SN1', nowSec: NOW_BEFORE_EXPIRY }, SCOPE);
    assert.equal(r.indexer.degraded, true);
    assert.equal(r.verdict, 'REGISTERED');

    db._getColMap(COLLECTION_INDEXER_CHECKPOINTS).clear();
    r = await resolveMedicineVerification(db, { gtin: GTIN13, serialNumber: 'SN1', nowSec: NOW_BEFORE_EXPIRY }, SCOPE);
    assert.equal(r.indexer.degraded, true);
    assert.equal(r.indexer.status, null);
  });
});

describe('Phase 5: operator resume of a HALTED checkpoint', () => {
  it('moves HALTED to SYNCED, clears the lease and keeps progress', async () => {
    const db = createMockFirestore();
    setCheckpoint(db, 'HALTED', 250);
    const service = createFirestoreService({ firestoreInstance: db });

    const outcome = await resumeHaltedCheckpoint(service, CHAIN_ID, CONTRACT);
    assert.equal(outcome.action, 'RESUMED');
    const cp = db._getDoc(COLLECTION_INDEXER_CHECKPOINTS, computeCheckpointId(CHAIN_ID, CONTRACT))!;
    assert.equal(cp.status, 'SYNCED');
    assert.equal(cp.lastIndexedBlock, 250);
    assert.equal(cp.version, 8);
    assert.equal(cp.leaseOwnerId, null);
    assert.equal(cp.leaseExpiresAt, null);
    assert.equal(cp.consecutiveRpcErrors, 0);
  });

  it('leaves non-HALTED checkpoints untouched', async () => {
    for (const status of ['SYNCED', 'INGESTING', 'RECOVERING']) {
      const db = createMockFirestore();
      setCheckpoint(db, status);
      const before = db._getDoc(COLLECTION_INDEXER_CHECKPOINTS, computeCheckpointId(CHAIN_ID, CONTRACT));
      const outcome = await resumeHaltedCheckpoint(createFirestoreService({ firestoreInstance: db }), CHAIN_ID, CONTRACT);
      assert.deepEqual(outcome, { action: 'NOT_HALTED', status });
      assert.deepEqual(db._getDoc(COLLECTION_INDEXER_CHECKPOINTS, computeCheckpointId(CHAIN_ID, CONTRACT)), before);
    }
  });

  it('reports a missing checkpoint', async () => {
    const db = createMockFirestore();
    const outcome = await resumeHaltedCheckpoint(createFirestoreService({ firestoreInstance: db }), CHAIN_ID, CONTRACT);
    assert.deepEqual(outcome, { action: 'NO_CHECKPOINT' });
  });
});
