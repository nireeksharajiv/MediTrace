import { isAddress, type Address } from "viem";

import {
  loadProfile,
  OFFLINE_PROFILE,
  type MediTraceProfile,
} from "./config.js";

/**
 * Trusted EIP-712 domain for offline authorization packets.
 *
 * Offline verification must never trust the domain supplied inside a packet:
 * a packet genuinely signed for another chain or another contract would
 * otherwise pass local signature verification. Packets are checked against
 * these values, and signatures are recovered with these values.
 *
 * The values come from the trusted network configuration
 * (config/networks.json, "localhost" profile).
 */
export interface TrustedDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: Address;
}

/** The EIP-712 domain of the MediTrace deployment described by a profile. */
export function trustedDomainFor(profile: MediTraceProfile): TrustedDomain {
  return {
    name: profile.eip712.name,
    version: profile.eip712.version,
    chainId: profile.chainId,
    verifyingContract: profile.contractAddress,
  };
}

export const TRUSTED_EIP712_DOMAIN: Readonly<TrustedDomain> = Object.freeze(
  trustedDomainFor(loadProfile(OFFLINE_PROFILE))
);

/** Must match TRANSFER_AUTHORIZATION_TYPEHASH in contracts/MediTrace.sol. */
export const TRANSFER_AUTHORIZATION_TYPES = {
  TransferAuthorization: [
    { name: "gtin", type: "string" },
    { name: "serialNumber", type: "string" },
    { name: "batchNumber", type: "string" },
    { name: "manufacturer", type: "address" },
    { name: "distributor", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

export class UntrustedDomainError extends Error {
  constructor(reason: string) {
    super(`Untrusted EIP-712 domain: ${reason}`);
    this.name = "UntrustedDomainError";
  }
}

const DOMAIN_FIELDS = ["name", "version", "chainId", "verifyingContract"];

/**
 * Accepts a positive safe integer, either as a JSON number or as a
 * plain decimal string. Hex strings, signs, decimals and whitespace
 * are rejected rather than coerced.
 */
function parseChainId(value: unknown): number {
  if (typeof value === "number") {
    if (Number.isSafeInteger(value) && value > 0) {
      return value;
    }
  } else if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) {
    const parsed = Number(value);

    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }

  throw new UntrustedDomainError(
    `chainId must be a positive decimal integer, got ${JSON.stringify(value)}`
  );
}

/**
 * Checks a packet's EIP-712 domain against the trusted domain and returns
 * the trusted domain, which callers must use for signature recovery.
 *
 * Throws UntrustedDomainError on any mismatch or malformed field.
 */
export function assertTrustedDomain(
  candidate: unknown,
  expected: Readonly<TrustedDomain> = TRUSTED_EIP712_DOMAIN
): TrustedDomain {
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    Array.isArray(candidate)
  ) {
    throw new UntrustedDomainError("domain is missing or not an object");
  }

  const domain = candidate as Record<string, unknown>;

  const unexpected = Object.keys(domain).filter(
    (key) => !DOMAIN_FIELDS.includes(key)
  );

  if (unexpected.length > 0) {
    throw new UntrustedDomainError(
      `unexpected field(s): ${unexpected.join(", ")}`
    );
  }

  if (domain.name !== expected.name) {
    throw new UntrustedDomainError(
      `name must be "${expected.name}", got ${JSON.stringify(domain.name)}`
    );
  }

  if (domain.version !== expected.version) {
    throw new UntrustedDomainError(
      `version must be "${expected.version}", got ${JSON.stringify(domain.version)}`
    );
  }

  const chainId = parseChainId(domain.chainId);

  if (chainId !== expected.chainId) {
    throw new UntrustedDomainError(
      `chainId must be ${expected.chainId}, got ${chainId}`
    );
  }

  const contract = domain.verifyingContract;

  if (typeof contract !== "string" || !isAddress(contract, { strict: false })) {
    throw new UntrustedDomainError(
      `verifyingContract is not a valid address: ${JSON.stringify(contract)}`
    );
  }

  if (contract.toLowerCase() !== expected.verifyingContract.toLowerCase()) {
    throw new UntrustedDomainError(
      `verifyingContract must be ${expected.verifyingContract}, got ${contract}`
    );
  }

  return { ...expected };
}
