/**
 * MediTrace Contract Interfaces & ABI Definitions
 */

import { ethers } from 'ethers';
import { MEDITRACE_ABI, MEDITRACE_EVENT_NAMES, type MediTraceEventName } from './abi.js';

export { MEDITRACE_ABI, MEDITRACE_EVENT_NAMES, type MediTraceEventName };

export interface ContractBinding {
  address: string;
  chainId: number;
}

export const CONTRACT_METADATA = {
  contractName: 'MediTrace',
  standardVersion: '0.8.28',
  totalSupportedEvents: 19
} as const;

/**
 * Singleton Interface instance configured with actual compiled MediTrace ABI
 */
export const mediTraceInterface: ethers.Interface = new ethers.Interface(MEDITRACE_ABI);

/**
 * Map of event name to canonical topic0 32-byte hash
 */
export const EVENT_TOPIC_HASHES = Object.fromEntries(
  MEDITRACE_EVENT_NAMES.map((name) => {
    const fragment = mediTraceInterface.getEvent(name);
    if (!fragment) {
      throw new Error(`Failed to resolve event fragment for ${name}`);
    }
    return [name, fragment.topicHash];
  })
) as Record<MediTraceEventName, string>;

/**
 * Reverse map of topic0 hash to event name
 */
export const TOPIC_HASH_TO_EVENT_NAME = Object.fromEntries(
  Object.entries(EVENT_TOPIC_HASHES).map(([name, hash]) => [hash.toLowerCase(), name as MediTraceEventName])
) as Record<string, MediTraceEventName>;

export function getContractBinding(address: string, chainId: number): ContractBinding {
  if (!ethers.isAddress(address)) {
    throw new Error(`Invalid contract address: ${address}`);
  }
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`Invalid chain ID: ${chainId}`);
  }
  return {
    address: address.toLowerCase(),
    chainId
  };
}

export function getMediTraceInterface(): ethers.Interface {
  return mediTraceInterface;
}
