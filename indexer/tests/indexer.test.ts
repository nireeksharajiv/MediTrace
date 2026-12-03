import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config/index.js';
import { computeEventId } from '../src/events/index.js';
import { getContractBinding, CONTRACT_METADATA } from '../src/contracts/index.js';
import { createFirestoreService } from '../src/firestore/index.js';
import { createEventIndexer } from '../src/indexing/index.js';
import { createRecoveryManager } from '../src/recovery/index.js';

describe('MediTrace Indexer Structural Verification', () => {
  it('loads default configuration cleanly', () => {
    const config = loadConfig();
    assert.equal(typeof config.chainId, 'number');
    assert.equal(typeof config.contractAddress, 'string');
    assert.ok(config.pollIntervalMs > 0);
  });

  it('computes deterministic event identifiers', () => {
    const eventId = computeEventId(
      31337,
      '0x5FbDB2315678afecb367f032d93F642f64180aa3',
      '0x' + '12'.repeat(32),
      '0x' + 'ab'.repeat(32),
      0
    );
    assert.ok(eventId.startsWith('31337_0x5fbdb2315678afecb367f032d93f642f64180aa3_'));
  });

  it('binds contract metadata accurately', () => {
    const binding = getContractBinding('0x5FbDB2315678afecb367f032d93F642f64180aa3', 31337);
    assert.equal(binding.address, '0x5fbdb2315678afecb367f032d93f642f64180aa3');
    assert.equal(binding.chainId, 31337);
    assert.equal(CONTRACT_METADATA.contractName, 'MediTrace');
  });

  it('initializes module placeholders safely without side-effects', () => {
    const firestore = createFirestoreService();
    assert.equal(firestore.isInitialized(), false);

    const indexer = createEventIndexer();
    assert.equal(indexer.isRunning, false);

    const recovery = createRecoveryManager();
    assert.equal(recovery.reorgRecoveryInProgress, false);
  });
});
