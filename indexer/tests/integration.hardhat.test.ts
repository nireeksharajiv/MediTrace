/**
 * End-to-end backend integration: local Hardhat chain -> indexer -> read model.
 *
 * Skipped unless MEDITRACE_INTEGRATION_RPC_URL and MEDITRACE_INTEGRATION_CONTRACT
 * point at a local Hardhat node with MediTrace deployed (blockchain:
 * `npx hardhat node` + `npx hardhat run scripts/deploy-local.ts --network localhost`).
 * Uses the real RPC client, orchestrator and materialization engine. Firestore
 * is the in-memory test double, so no Firebase project is touched.
 *
 * Only local, unlocked Hardhat development accounts sign transactions.
 */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import type { IndexerConfig } from '../src/config/index.js';
import {
  COLLECTION_BLOCKCHAIN_EVENTS,
  COLLECTION_INDEXER_CHECKPOINTS,
  computeCheckpointId,
  createFirestoreService
} from '../src/firestore/index.js';
import { createEventIndexer, type EventIndexerOrchestrator } from '../src/indexing/index.js';
import {
  COLLECTION_MATERIALIZED_EVENT_RECEIPTS,
  createStateMaterializationEngine
} from '../src/materialization/index.js';
import {
  createReadModelProjector,
  resolveMedicineVerification,
  verifyAgainstChain
} from '../src/readModel/index.js';
import { createRpcClient } from '../src/rpc/index.js';
import { createMockFirestore, type MockFirestore } from './helpers/mockFirestore.js';

const RPC_URL = process.env.MEDITRACE_INTEGRATION_RPC_URL;
const CONTRACT = process.env.MEDITRACE_INTEGRATION_CONTRACT?.toLowerCase();
const CHAIN_ID = 31337;

const WRITE_ABI = [
  'function authorizeManufacturer(address account)',
  'function authorizeDistributor(address account)',
  'function manufacturers(address) view returns (bool)',
  'function distributors(address) view returns (bool)',
  'function registerMedicine(string gtin, string serialNumber, string batchNumber, string expiryDate)',
  'function dispatchMedicine(string gtin, string serialNumber, address distributor)',
  'function receiveMedicine(string gtin, string serialNumber)',
  'function quarantineBatchMfr(string gtin, string batchNumber, string reason)'
];

// Unique per run so the test can be repeated against the same node.
const RUN = Date.now().toString(36).toUpperCase();
const GTIN13 = '8901234567890';
const GTIN14 = '0' + GTIN13;
const BATCH = `IT-${RUN}`;
const EXPIRY = '2029-12-31';
const NOW = Date.UTC(2027, 0, 1) / 1000;

describe('Phase 5 integration: Hardhat -> indexer -> read model', { skip: !RPC_URL || !CONTRACT }, () => {
  let provider: ethers.JsonRpcProvider;
  let db: MockFirestore;
  let config: IndexerConfig;
  let scope: { chainId: number; contractAddress: string };

  const send = async (from: number, fn: string, args: unknown[]) => {
    const signer = await provider.getSigner(from);
    const c = new ethers.Contract(CONTRACT!, WRITE_ABI, signer);
    const tx = await c.getFunction(fn)(...args);
    await tx.wait();
  };
  const mine = (n: number) => provider.send('hardhat_mine', ['0x' + n.toString(16)]);

  const newOrchestrator = (hooks?: Parameters<typeof createEventIndexer>[0]['hooks']): EventIndexerOrchestrator => {
    const rpcClient = createRpcClient(config);
    return createEventIndexer({
      config,
      rpcClient,
      firestoreService: createFirestoreService({ firestoreInstance: db }),
      materializationEngine: createStateMaterializationEngine({
        db,
        rpcClient,
        contractAddress: config.contractAddress,
        chainId: config.chainId
      }),
      startBlock: 0,
      hooks,
      projectReadModel: createReadModelProjector(db, scope)
    });
  };
  const checkpoint = () =>
    db._getDoc(COLLECTION_INDEXER_CHECKPOINTS, computeCheckpointId(CHAIN_ID, CONTRACT!))!;

  before(async () => {
    provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true });
    db = createMockFirestore();
    scope = { chainId: CHAIN_ID, contractAddress: CONTRACT! };
    config = {
      rpcUrl: RPC_URL!,
      chainId: CHAIN_ID,
      contractAddress: CONTRACT!,
      finalityMode: 'CONFIRMATION_DEPTH',
      blockConfirmations: 1,
      maxLagBlocks: 12,
      staleTimeoutMs: 900000,
      pollIntervalMs: 50,
      blockChunkSize: 500,
      rpcTimeoutMs: 10000,
      rpcMaxRetries: 2,
      rpcRetryDelayMs: 100,
      reorgHistoryWindow: 256
    };

    // Accounts 0 (admin), 1 (manufacturer), 2 (distributor): local dev keys only.
    const reader = new ethers.Contract(CONTRACT!, WRITE_ABI, provider);
    const mfr = await (await provider.getSigner(1)).getAddress();
    const dist = await (await provider.getSigner(2)).getAddress();
    if (!(await reader.getFunction('manufacturers')(mfr))) await send(0, 'authorizeManufacturer', [mfr]);
    if (!(await reader.getFunction('distributors')(dist))) await send(0, 'authorizeDistributor', [dist]);

    await send(1, 'registerMedicine', [GTIN13, `SN-${RUN}-1`, BATCH, EXPIRY]);
    await send(1, 'registerMedicine', [GTIN13, `SN-${RUN}-2`, BATCH, EXPIRY]);
    await send(1, 'dispatchMedicine', [GTIN13, `SN-${RUN}-1`, dist]);
    await send(2, 'receiveMedicine', [GTIN13, `SN-${RUN}-1`]);
    await mine(2);
  });

  it('indexes the full history and matches on-chain state exactly', async () => {
    const result = await newOrchestrator().runCycle();
    assert.equal(result.status, 'SYNCED');
    assert.equal(checkpoint().status, 'SYNCED');

    const report = await verifyAgainstChain(db, createRpcClient(config), scope);
    assert.deepEqual(report.mismatches, []);
    assert.equal(report.ok, true);
    assert.ok(report.counts.medicineUnits >= 2);
    assert.equal(report.counts.receipts, report.counts.canonicalEvents);
  });

  it('resolves a 14-digit scan to the on-chain lifecycle', async () => {
    const received = await resolveMedicineVerification(db, { gtin: GTIN14, serialNumber: `SN-${RUN}-1`, nowSec: NOW }, scope);
    assert.equal(received.verdict, 'REGISTERED');
    assert.equal(received.lifecycle?.status, 'Received');
    assert.equal(received.safety?.status, 'NORMAL');
    assert.equal(received.indexer.degraded, false);

    const registered = await resolveMedicineVerification(db, { gtin: GTIN13, serialNumber: `SN-${RUN}-2`, nowSec: NOW }, scope);
    assert.equal(registered.lifecycle?.status, 'Registered');

    const unknown = await resolveMedicineVerification(db, { gtin: GTIN13, serialNumber: `SN-${RUN}-X`, nowSec: NOW }, scope);
    assert.equal(unknown.verdict, 'NOT_REGISTERED');
  });

  it('is idempotent across a restart (fresh orchestrator, same Firestore)', async () => {
    const events = db._getColMap(COLLECTION_BLOCKCHAIN_EVENTS).size;
    const receipts = db._getColMap(COLLECTION_MATERIALIZED_EVENT_RECEIPTS).size;
    const result = await newOrchestrator().runCycle();
    assert.notEqual(result.status, 'NO_SAFE_BLOCKS');
    assert.equal(db._getColMap(COLLECTION_BLOCKCHAIN_EVENTS).size, events);
    assert.equal(db._getColMap(COLLECTION_MATERIALIZED_EVENT_RECEIPTS).size, receipts);
    assert.equal((await verifyAgainstChain(db, createRpcClient(config), scope)).ok, true);
  });

  it('recovers from a transient Firestore failure without halting, then reflects a batch quarantine', async () => {
    await send(1, 'quarantineBatchMfr', [GTIN13, BATCH, 'Integration cold-chain alert']);
    await mine(2);

    let injected = false;
    const faulty = newOrchestrator({
      beforeMaterializeEvent: () => {
        if (!injected) {
          injected = true;
          db._injectTransientTransactionFailures(1);
        }
      }
    });
    await assert.rejects(faulty.runCycle());
    assert.equal(injected, true);
    assert.equal(checkpoint().status, 'SYNCED', 'a transient Firestore error must not HALT the indexer');
    assert.equal(checkpoint().leaseOwnerId, null);

    const retried = await newOrchestrator().runCycle();
    assert.equal(retried.status, 'SYNCED');

    const report = await verifyAgainstChain(db, createRpcClient(config), scope);
    assert.deepEqual(report.mismatches, []);

    for (const n of [1, 2]) {
      const r = await resolveMedicineVerification(db, { gtin: GTIN14, serialNumber: `SN-${RUN}-${n}`, nowSec: NOW }, scope);
      assert.equal(r.safety?.status, 'QUARANTINED');
      assert.equal(r.safety?.reason, 'Integration cold-chain alert');
    }
  });

  it('detects Firestore records that disagree with the chain, including invalid documents', async () => {
    const units = db._getColMap('medicine_units');
    const participants = db._getColMap('participants');
    const [unitId, unit] = Array.from(units.entries()).find(([, u]) => u.serialNumber === `SN-${RUN}-2`)!;
    const dist = (await (await provider.getSigner(2)).getAddress()).toLowerCase();
    const participant = participants.get(dist)!;

    // Invalid document: Received without receipt metadata.
    units.set(unitId, { ...unit, status: 'Received' });
    // Valid document, wrong value: role revoked in Firestore only.
    participants.set(dist, { ...participant, isDistributor: false });

    const report = await verifyAgainstChain(db, createRpcClient(config), scope);
    assert.equal(report.ok, false);
    assert.ok(report.mismatches.some((m) => m.documentId === unitId && m.field === 'document'));
    assert.ok(report.mismatches.some((m) => m.documentId === dist && m.field === 'isDistributor'));
    assert.equal(report.mismatches.length, 2);

    units.set(unitId, unit);
    participants.set(dist, participant);
    assert.equal((await verifyAgainstChain(db, createRpcClient(config), scope)).ok, true);
  });
});
