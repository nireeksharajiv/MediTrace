import type { Address, PublicClient } from "viem";

import type { MediTraceProfile } from "./config.js";

/**
 * Mandatory deployment validation for online scripts.
 *
 * Before any read, write or signature, an online script must confirm that
 * the node it is connected to is running the configured MediTrace
 * deployment:
 *   1. the chain ID equals the profile's chain ID;
 *   2. contract code exists at the configured address;
 *   3. the contract's EIP-5267 eip712Domain() returns exactly the
 *      configured name, version, chain ID and verifying contract.
 *
 * Check 3 ties the trusted offline domain to the deployed contract.
 */

/** OpenZeppelin EIP712 (EIP-5267) domain getter, inherited by MediTrace. */
export const EIP712_DOMAIN_ABI = [
  {
    type: "function",
    name: "eip712Domain",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "fields", type: "bytes1" },
      { name: "name", type: "string" },
      { name: "version", type: "string" },
      { name: "chainId", type: "uint256" },
      { name: "verifyingContract", type: "address" },
      { name: "salt", type: "bytes32" },
      { name: "extensions", type: "uint256[]" },
    ],
  },
] as const;

export const DEPLOY_COMMAND =
  "npx hardhat run scripts/deploy-local.ts --network localhost";

export class DeploymentValidationError extends Error {
  constructor(message: string) {
    super(`Deployment validation failed: ${message}`);
    this.name = "DeploymentValidationError";
  }
}

export type DeploymentReader = Pick<
  PublicClient,
  "getChainId" | "getCode" | "readContract"
>;

export async function assertDeployment(
  client: DeploymentReader,
  profile: MediTraceProfile
): Promise<void> {
  const address = profile.contractAddress;
  const chainId = await client.getChainId();

  if (chainId !== profile.chainId) {
    throw new DeploymentValidationError(
      `connected chain ID ${chainId} does not match the configured ` +
        `chain ID ${profile.chainId} for "${profile.name}"`
    );
  }

  const code = await client.getCode({ address });

  if (code === undefined || code === "0x") {
    throw new DeploymentValidationError(
      `no contract code at ${address} on chain ${chainId}. ` +
        `On a fresh node, run first: ${DEPLOY_COMMAND}`
    );
  }

  let domain: readonly unknown[];

  try {
    domain = await client.readContract({
      address,
      abi: EIP712_DOMAIN_ABI,
      functionName: "eip712Domain",
    });
  } catch {
    throw new DeploymentValidationError(
      `the contract at ${address} does not expose eip712Domain(); ` +
        `it is not a MediTrace deployment`
    );
  }

  const [, name, version, domainChainId, verifyingContract] = domain as [
    string,
    string,
    string,
    bigint,
    Address,
  ];

  const mismatches: string[] = [];

  if (name !== profile.eip712.name) {
    mismatches.push(`name "${name}" (expected "${profile.eip712.name}")`);
  }

  if (version !== profile.eip712.version) {
    mismatches.push(`version "${version}" (expected "${profile.eip712.version}")`);
  }

  if (domainChainId !== BigInt(profile.chainId)) {
    mismatches.push(`chainId ${domainChainId} (expected ${profile.chainId})`);
  }

  if (verifyingContract.toLowerCase() !== address.toLowerCase()) {
    mismatches.push(`verifyingContract ${verifyingContract} (expected ${address})`);
  }

  if (mismatches.length > 0) {
    throw new DeploymentValidationError(
      `the EIP-712 domain of the contract at ${address} does not match ` +
        `the configuration: ${mismatches.join("; ")}`
    );
  }
}

/**
 * Picks the wallet for a configured actor by address, never by position.
 */
export function resolveActor<W extends { account: { address: Address } }>(
  wallets: readonly W[],
  address: Address,
  role: string
): W {
  const wallet = wallets.find(
    (candidate) =>
      candidate.account.address.toLowerCase() === address.toLowerCase()
  );

  if (!wallet) {
    throw new DeploymentValidationError(
      `no wallet available for the configured ${role} ${address}`
    );
  }

  return wallet;
}
