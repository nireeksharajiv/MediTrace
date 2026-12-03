import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  mediTraceInterface,
  MEDITRACE_EVENT_NAMES,
  EVENT_TOPIC_HASHES,
  type MediTraceEventName
} from '../src/contracts/index.js';
import {
  computeEventId,
  decodeEventLog,
  tryDecodeEventLog,
  type RawEventLog
} from '../src/events/index.js';

describe('MediTrace Phase 3C — Step 2: Contract ABI & Event Decoder Tests', () => {
  const dummyChainId = 31337;
  const dummyContract = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
  const dummyBlockHash = '0x' + '11'.repeat(32);
  const dummyTxHash = '0x' + '22'.repeat(32);
  const dummyTxIndex = 0;
  const dummyLogIndex = 0;
  const dummyBlockNumber = 100;

  const expected19Events: MediTraceEventName[] = [
    'DefectReported',
    'DistributorAuthorized',
    'DistributorRevoked',
    'GlobalBatchQuarantineLifted',
    'GlobalBatchQuarantined',
    'GlobalBatchRecalled',
    'ManufacturerAuthorized',
    'ManufacturerRevoked',
    'MedicineDispatched',
    'MedicineQuarantineLifted',
    'MedicineQuarantined',
    'MedicineRecalled',
    'MedicineReceived',
    'MedicineReceivedUnderSafetyHold',
    'MedicineRegistered',
    'MfrBatchQuarantineLifted',
    'MfrBatchQuarantined',
    'MfrBatchRecalled',
    'TransferAuthorizationUsed'
  ];

  describe('1. All 19 Event Signatures & Topics Coverage', () => {
    it('supports exactly 19 distinct MediTrace events', () => {
      assert.equal(MEDITRACE_EVENT_NAMES.length, 19);
      const uniqueNames = new Set(MEDITRACE_EVENT_NAMES);
      assert.equal(uniqueNames.size, 19);
    });

    it('contains all required 19 event names from architecture specification', () => {
      for (const eventName of expected19Events) {
        assert.ok(MEDITRACE_EVENT_NAMES.includes(eventName), `Missing event: ${eventName}`);
        const topic0 = EVENT_TOPIC_HASHES[eventName];
        assert.ok(topic0 && /^0x[0-9a-fA-F]{64}$/.test(topic0), `Invalid topic0 for ${eventName}`);
      }
    });

    it('resolves valid event fragments on ethers Interface for every event', () => {
      for (const eventName of expected19Events) {
        const fragment = mediTraceInterface.getEvent(eventName);
        assert.ok(fragment, `Fragment not found for ${eventName}`);
        assert.equal(fragment.name, eventName);
      }
    });
  });

  describe('2. Deterministic Event ID Uniqueness & Validation', () => {
    const baseChainId = 31337;
    const baseContract = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
    const baseBlockHash = '0x' + 'aa'.repeat(32);
    const baseTxHash = '0x' + 'bb'.repeat(32);
    const baseLogIndex = 5;

    it('computes exact canonical event ID format', () => {
      const id = computeEventId(baseChainId, baseContract, baseBlockHash, baseTxHash, baseLogIndex);
      const expected = `${baseChainId}_${baseContract.toLowerCase()}_${baseBlockHash.toLowerCase()}_${baseTxHash.toLowerCase()}_${baseLogIndex}`;
      assert.equal(id, expected);
    });

    it('is case-insensitive for addresses and hashes', () => {
      const id1 = computeEventId(baseChainId, baseContract.toUpperCase(), baseBlockHash.toUpperCase(), baseTxHash.toUpperCase(), baseLogIndex);
      const id2 = computeEventId(baseChainId, baseContract.toLowerCase(), baseBlockHash.toLowerCase(), baseTxHash.toLowerCase(), baseLogIndex);
      assert.equal(id1, id2);
    });

    it('changes when chainId changes', () => {
      const idA = computeEventId(baseChainId, baseContract, baseBlockHash, baseTxHash, baseLogIndex);
      const idB = computeEventId(1, baseContract, baseBlockHash, baseTxHash, baseLogIndex);
      assert.notEqual(idA, idB);
    });

    it('changes when contractAddress changes', () => {
      const idA = computeEventId(baseChainId, baseContract, baseBlockHash, baseTxHash, baseLogIndex);
      const altContract = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
      const idB = computeEventId(baseChainId, altContract, baseBlockHash, baseTxHash, baseLogIndex);
      assert.notEqual(idA, idB);
    });

    it('changes when blockHash changes', () => {
      const idA = computeEventId(baseChainId, baseContract, baseBlockHash, baseTxHash, baseLogIndex);
      const altBlockHash = '0x' + 'cc'.repeat(32);
      const idB = computeEventId(baseChainId, baseContract, altBlockHash, baseTxHash, baseLogIndex);
      assert.notEqual(idA, idB);
    });

    it('changes when txHash changes', () => {
      const idA = computeEventId(baseChainId, baseContract, baseBlockHash, baseTxHash, baseLogIndex);
      const altTxHash = '0x' + 'dd'.repeat(32);
      const idB = computeEventId(baseChainId, baseContract, baseBlockHash, altTxHash, baseLogIndex);
      assert.notEqual(idA, idB);
    });

    it('changes when logIndex changes', () => {
      const idA = computeEventId(baseChainId, baseContract, baseBlockHash, baseTxHash, baseLogIndex);
      const idB = computeEventId(baseChainId, baseContract, baseBlockHash, baseTxHash, baseLogIndex + 1);
      assert.notEqual(idA, idB);
    });

    it('throws on invalid chainId', () => {
      assert.throws(() => computeEventId(0, baseContract, baseBlockHash, baseTxHash, baseLogIndex), /Invalid chainId/);
      assert.throws(() => computeEventId(-1, baseContract, baseBlockHash, baseTxHash, baseLogIndex), /Invalid chainId/);
    });

    it('throws on invalid contract address', () => {
      assert.throws(() => computeEventId(baseChainId, 'not-an-address', baseBlockHash, baseTxHash, baseLogIndex), /Invalid contractAddress/);
    });

    it('throws on invalid hashes', () => {
      assert.throws(() => computeEventId(baseChainId, baseContract, '0x123', baseTxHash, baseLogIndex), /Invalid blockHash/);
      assert.throws(() => computeEventId(baseChainId, baseContract, baseBlockHash, '0x123', baseLogIndex), /Invalid txHash/);
    });

    it('throws on negative logIndex', () => {
      assert.throws(() => computeEventId(baseChainId, baseContract, baseBlockHash, baseTxHash, -1), /Invalid logIndex/);
    });
  });

  describe('3. Successful Decoding Across All 19 Events', () => {
    it('decodes MedicineRegistered accurately without precision loss', () => {
      const medicineId = '0x' + '33'.repeat(32);
      const gtin = '0101234567890128';
      const serialNumber = 'SN-2026-999888';
      const manufacturer = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

      const encoded = mediTraceInterface.encodeEventLog(
        mediTraceInterface.getEvent('MedicineRegistered')!,
        [medicineId, gtin, serialNumber, manufacturer]
      );

      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: dummyTxIndex,
        blockHash: dummyBlockHash,
        blockNumber: dummyBlockNumber,
        logIndex: 0,
        topics: encoded.topics,
        data: encoded.data
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId, expectedContractAddress: dummyContract });
      assert.ok(result.success);
      if (!result.success) return;

      assert.equal(result.event.eventName, 'MedicineRegistered');
      assert.equal(result.event.transactionIndex, dummyTxIndex);
      assert.equal(result.event.args.medicineId, medicineId.toLowerCase());
      assert.equal(result.event.args.gtin, gtin);
      assert.equal(result.event.args.serialNumber, serialNumber);
      assert.equal(result.event.args.manufacturer, manufacturer.toLowerCase());
      assert.equal(result.event.indexedParams.medicineId, medicineId.toLowerCase());
      assert.equal(result.event.indexedParams.manufacturer, manufacturer.toLowerCase());
      assert.equal(result.event.nonIndexedParams.gtin, gtin);
      assert.equal(result.event.nonIndexedParams.serialNumber, serialNumber);
      assert.ok(result.event.entityKeys.includes(`medicine:${medicineId.toLowerCase()}`));
      assert.ok(result.event.entityKeys.includes(`mfr:${manufacturer.toLowerCase()}`));
    });

    it('decodes MedicineQuarantined preserving timestamp uint256 precision as decimal string', () => {
      const medicineId = '0x' + '44'.repeat(32);
      const gtin = '0101234567890128';
      const serialNumber = 'SN-QUAR-001';
      const reason = 'Temperature excursion recorded during transit';
      const initiator = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
      const timestamp = 1774880000000n; // uint256 bigint

      const encoded = mediTraceInterface.encodeEventLog(
        mediTraceInterface.getEvent('MedicineQuarantined')!,
        [medicineId, gtin, serialNumber, reason, initiator, timestamp]
      );

      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 1,
        blockHash: dummyBlockHash,
        blockNumber: dummyBlockNumber,
        logIndex: 1,
        topics: encoded.topics,
        data: encoded.data
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId, expectedContractAddress: dummyContract });
      assert.ok(result.success);
      if (!result.success) return;

      assert.equal(result.event.eventName, 'MedicineQuarantined');
      assert.equal(result.event.transactionIndex, 1);
      assert.equal(result.event.args.medicineId, medicineId.toLowerCase());
      assert.equal(result.event.args.initiator, initiator.toLowerCase());
      assert.equal(result.event.args.reason, reason);
      assert.equal(result.event.args.timestamp, '1774880000000');
    });

    it('decodes MedicineReceivedUnderSafetyHold preserving uint8 effectiveSafetyStatus', () => {
      const medicineId = '0x' + '55'.repeat(32);
      const distributor = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
      const effectiveSafetyStatus = 2; // Recalled (uint8)
      const reason = 'Batch recalled by manufacturer';
      const timestamp = 1774889999n;

      const encoded = mediTraceInterface.encodeEventLog(
        mediTraceInterface.getEvent('MedicineReceivedUnderSafetyHold')!,
        [medicineId, distributor, effectiveSafetyStatus, reason, timestamp]
      );

      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 2,
        blockHash: dummyBlockHash,
        blockNumber: dummyBlockNumber,
        logIndex: 2,
        topics: encoded.topics,
        data: encoded.data
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.ok(result.success);
      if (!result.success) return;

      assert.equal(result.event.eventName, 'MedicineReceivedUnderSafetyHold');
      assert.equal(result.event.transactionIndex, 2);
      assert.equal(result.event.args.effectiveSafetyStatus, 2);
      assert.equal(typeof result.event.args.effectiveSafetyStatus, 'number');
    });

    it('encodes and decodes every one of the 19 events successfully', () => {
      const dummyAddress = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
      const dummyBytes32 = '0x' + '55'.repeat(32);

      const sampleValuesForType = (type: string, name: string): unknown => {
        if (type === 'address') return dummyAddress;
        if (type === 'bytes32') return dummyBytes32;
        if (type === 'uint8') return 1;
        if (type === 'uint256') return 1234567890n;
        if (type === 'string') return `test_${name}`;
        if (type === 'bool') return true;
        throw new Error(`Unhandled type for testing: ${type}`);
      };

      for (const eventName of expected19Events) {
        const fragment = mediTraceInterface.getEvent(eventName)!;
        const testArgs = fragment.inputs.map(input => sampleValuesForType(input.type, input.name));

        const encoded = mediTraceInterface.encodeEventLog(fragment, testArgs);
        const rawLog: RawEventLog = {
          address: dummyContract,
          transactionHash: dummyTxHash,
          transactionIndex: 0,
          blockHash: dummyBlockHash,
          blockNumber: 1,
          logIndex: 0,
          topics: encoded.topics,
          data: encoded.data
        };

        const result = decodeEventLog(rawLog, { chainId: dummyChainId });
        assert.ok(result.success, `Failed to decode ${eventName}: ${result.success ? '' : result.message}`);
        assert.equal(result.event.eventName, eventName);
        assert.equal(result.event.transactionIndex, 0);
      }
    });
  });

  describe('4. Malformed Log & Metadata Rejection', () => {
    it('rejects missing transactionIndex', () => {
      const rawLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 0,
        topics: [EVENT_TOPIC_HASHES['DistributorAuthorized']],
        data: '0x'
      } as unknown as RawEventLog;

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'MISSING_METADATA');
        assert.ok(result.message.includes('transactionIndex'));
      }
    });

    it('rejects negative transactionIndex', () => {
      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: -1,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 0,
        topics: [EVENT_TOPIC_HASHES['DistributorAuthorized']],
        data: '0x'
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'MISSING_METADATA');
        assert.ok(result.message.includes('transactionIndex'));
      }
    });

    it('rejects non-integer transactionIndex', () => {
      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 2.5,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 0,
        topics: [EVENT_TOPIC_HASHES['DistributorAuthorized']],
        data: '0x'
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'MISSING_METADATA');
        assert.ok(result.message.includes('transactionIndex'));
      }
    });

    it('rejects invalid blockHash explicitly with MISSING_METADATA', () => {
      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: '0x123', // not a 32-byte hex string
        blockNumber: 1,
        logIndex: 0,
        topics: [EVENT_TOPIC_HASHES['DistributorAuthorized']],
        data: '0x'
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'MISSING_METADATA');
        assert.ok(result.message.includes('blockHash'));
      }
    });

    it('rejects invalid transactionHash explicitly with MISSING_METADATA', () => {
      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: 'not-a-hash',
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 0,
        topics: [EVENT_TOPIC_HASHES['DistributorAuthorized']],
        data: '0x'
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'MISSING_METADATA');
        assert.ok(result.message.includes('transactionHash'));
      }
    });

    it('rejects negative or non-integer blockNumber with MISSING_METADATA', () => {
      const rawLogNeg: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: -5,
        logIndex: 0,
        topics: [EVENT_TOPIC_HASHES['DistributorAuthorized']],
        data: '0x'
      };
      const resultNeg = decodeEventLog(rawLogNeg, { chainId: dummyChainId });
      assert.equal(resultNeg.success, false);
      if (!resultNeg.success) {
        assert.equal(resultNeg.reason, 'MISSING_METADATA');
        assert.ok(resultNeg.message.includes('blockNumber'));
      }

      const rawLogFloat: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: 10.5,
        logIndex: 0,
        topics: [EVENT_TOPIC_HASHES['DistributorAuthorized']],
        data: '0x'
      };
      const resultFloat = decodeEventLog(rawLogFloat, { chainId: dummyChainId });
      assert.equal(resultFloat.success, false);
      if (!resultFloat.success) {
        assert.equal(resultFloat.reason, 'MISSING_METADATA');
        assert.ok(resultFloat.message.includes('blockNumber'));
      }
    });

    it('rejects negative or non-integer logIndex with MISSING_METADATA', () => {
      const rawLogNeg: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: -1,
        topics: [EVENT_TOPIC_HASHES['DistributorAuthorized']],
        data: '0x'
      };
      const resultNeg = decodeEventLog(rawLogNeg, { chainId: dummyChainId });
      assert.equal(resultNeg.success, false);
      if (!resultNeg.success) {
        assert.equal(resultNeg.reason, 'MISSING_METADATA');
        assert.ok(resultNeg.message.includes('logIndex'));
      }

      const rawLogFloat: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 3.14,
        topics: [EVENT_TOPIC_HASHES['DistributorAuthorized']],
        data: '0x'
      };
      const resultFloat = decodeEventLog(rawLogFloat, { chainId: dummyChainId });
      assert.equal(resultFloat.success, false);
      if (!resultFloat.success) {
        assert.equal(resultFloat.reason, 'MISSING_METADATA');
        assert.ok(resultFloat.message.includes('logIndex'));
      }
    });

    it('rejects empty topics array', () => {
      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 0,
        topics: [],
        data: '0x'
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'EMPTY_TOPICS');
      }
    });

    it('rejects invalid topic0 format', () => {
      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 0,
        topics: ['0x123'], // not 32 bytes
        data: '0x'
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'INVALID_TOPICS');
      }
    });

    it('rejects malformed odd-length hex data', () => {
      const validTopic = EVENT_TOPIC_HASHES['DistributorAuthorized'];
      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 0,
        topics: [validTopic, '0x' + '00'.repeat(12) + dummyContract.slice(2)],
        data: '0x123' // odd length
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'INVALID_DATA');
      }
    });

    it('rejects corrupted payload that fails ABI decoding', () => {
      const validTopic = EVENT_TOPIC_HASHES['MedicineRegistered'];
      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 0,
        topics: [validTopic, '0x' + '11'.repeat(32), '0x' + '00'.repeat(12) + dummyContract.slice(2)],
        data: '0x9999' // truncated invalid data for dynamic strings
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'DECODE_FAILED');
      }
    });

    it('rejects logs with contract address mismatch when expected address is specified', () => {
      const validTopic = EVENT_TOPIC_HASHES['DistributorAuthorized'];
      const rawLog: RawEventLog = {
        address: '0x1111111111111111111111111111111111111111',
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 0,
        topics: [validTopic, '0x' + '00'.repeat(12) + dummyContract.slice(2)],
        data: '0x'
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId, expectedContractAddress: dummyContract });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'ADDRESS_MISMATCH');
      }
    });
  });

  describe('5. Unsupported Events Rejection', () => {
    it('rejects foreign topic0 cleanly as UNSUPPORTED_EVENT', () => {
      const foreignTopic = '0x' + 'ff'.repeat(32);
      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 0,
        topics: [foreignTopic],
        data: '0x'
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'UNSUPPORTED_EVENT');
      }
      assert.equal(tryDecodeEventLog(rawLog, { chainId: dummyChainId }), null);
    });

    it('rejects EIP712DomainChanged as UNSUPPORTED_EVENT', () => {
      const eip712Topic = ethers.id('EIP712DomainChanged()');
      const rawLog: RawEventLog = {
        address: dummyContract,
        transactionHash: dummyTxHash,
        transactionIndex: 0,
        blockHash: dummyBlockHash,
        blockNumber: 1,
        logIndex: 0,
        topics: [eip712Topic],
        data: '0x'
      };

      const result = decodeEventLog(rawLog, { chainId: dummyChainId });
      assert.equal(result.success, false);
      if (!result.success) {
        assert.equal(result.reason, 'UNSUPPORTED_EVENT');
      }
    });
  });
});
