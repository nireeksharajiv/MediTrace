import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigurationError, loadConfig } from '../src/config/index.js';
import { computeEventId } from '../src/events/index.js';
import { getContractBinding, CONTRACT_METADATA } from '../src/contracts/index.js';
import { createFirestoreService } from '../src/firestore/index.js';
import { createEventIndexer } from '../src/indexing/index.js';
import { createRecoveryManager } from '../src/recovery/index.js';

describe('MediTrace Indexer Structural Verification', () => {
  // CHAIN_ID and CONTRACT_ADDRESS are mandatory (Issue 2); the other
  // settings keep their defaults.
  const requiredEnv = {
    CHAIN_ID: '31337',
    CONTRACT_ADDRESS: '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9'
  };

  it('loads configuration cleanly when the required values are set', () => {
    const config = loadConfig(requiredEnv);
    assert.equal(config.chainId, 31337);
    assert.equal(config.contractAddress, '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9');
    assert.ok(config.pollIntervalMs > 0);
  });

  it('refuses to start without CHAIN_ID or CONTRACT_ADDRESS instead of using defaults', () => {
    assert.throws(() => loadConfig({}), ConfigurationError);
    assert.throws(() => loadConfig({ CONTRACT_ADDRESS: requiredEnv.CONTRACT_ADDRESS }), /CHAIN_ID is required/);
    assert.throws(() => loadConfig({ CHAIN_ID: '31337' }), /CONTRACT_ADDRESS is required/);
    assert.throws(() => loadConfig({ ...requiredEnv, CHAIN_ID: '   ' }), /CHAIN_ID is required/);
  });

  it('rejects malformed CHAIN_ID and CONTRACT_ADDRESS values', () => {
    for (const CHAIN_ID of ['0x7a69', 'abc', '0', '-1', '31337.5']) {
      assert.throws(() => loadConfig({ ...requiredEnv, CHAIN_ID }), /CHAIN_ID must be a positive decimal integer/);
    }

    for (const CONTRACT_ADDRESS of ['0x123', 'not-an-address', '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9aa']) {
      assert.throws(() => loadConfig({ ...requiredEnv, CONTRACT_ADDRESS }), /CONTRACT_ADDRESS must be a 20-byte hex address/);
    }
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
    // An explicit config is now needed: without one, the factory loads it
    // from the environment, where CHAIN_ID and CONTRACT_ADDRESS are required.
    const firestore = createFirestoreService({ config: loadConfig(requiredEnv) });
    assert.equal(firestore.isInitialized(), false);

    const indexer = createEventIndexer();
    assert.equal(indexer.isRunning, false);

    const recovery = createRecoveryManager();
    assert.equal(recovery.reorgRecoveryInProgress, false);
  });
});
