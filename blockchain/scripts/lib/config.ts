import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  getAddress,
  getContractAddress,
  isAddress,
  type Address,
} from "viem";

/**
 * Central MediTrace network configuration.
 *
 * config/networks.json holds one profile per Hardhat network name. Profile
 * values are trusted: they decide which chain, contract and accounts the
 * scripts act on and what offline verification accepts. They are reviewed
 * changes to a committed file; there are deliberately no per-value
 * environment-variable overrides.
 *
 * Private keys and RPC URLs do not belong here (see hardhat.config.ts).
 */

export interface MediTraceProfile {
  readonly name: string;
  readonly chainId: number;
  readonly contractAddress: Address;
  readonly eip712: {
    readonly name: string;
    readonly version: string;
  };
  readonly actors: {
    readonly admin: Address;
    readonly manufacturers: readonly Address[];
    readonly distributor: Address;
  };
  readonly deployment: {
    /** Account that deploys the contract on a fresh local node. */
    readonly deployer: Address;
    /** Deployer nonce whose CREATE address is contractAddress. */
    readonly deployerNonce: number;
  };
}

/** The profile used by the offline scripts, which do not connect to a node. */
export const OFFLINE_PROFILE = "localhost";

export const CONFIG_PATH = fileURLToPath(
  new URL("../../config/networks.json", import.meta.url)
);

export class ConfigError extends Error {
  constructor(message: string) {
    super(`MediTrace configuration error: ${message}`);
    this.name = "ConfigError";
  }
}

type Json = Record<string, unknown>;

function asObject(value: unknown, path: string, keys: string[]): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError(`${path} must be an object`);
  }

  const object = value as Json;
  const unexpected = Object.keys(object).filter((key) => !keys.includes(key));
  const missing = keys.filter((key) => !(key in object));

  if (unexpected.length > 0) {
    throw new ConfigError(`${path} has unexpected field(s): ${unexpected.join(", ")}`);
  }

  if (missing.length > 0) {
    throw new ConfigError(`${path} is missing field(s): ${missing.join(", ")}`);
  }

  return object;
}

function asString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ConfigError(`${path} must be a non-empty string`);
  }

  return value;
}

function asAddress(value: unknown, path: string): Address {
  // Strict: mixed-case addresses must carry a valid EIP-55 checksum.
  if (typeof value !== "string" || !isAddress(value)) {
    throw new ConfigError(`${path} must be a valid address, got ${JSON.stringify(value)}`);
  }

  return getAddress(value);
}

function asInteger(value: unknown, path: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new ConfigError(`${path} must be an integer >= ${minimum}, got ${JSON.stringify(value)}`);
  }

  return value;
}

function parseProfile(name: string, value: unknown): MediTraceProfile {
  const path = `profile "${name}"`;
  const raw = asObject(value, path, ["chainId", "contractAddress", "eip712", "actors", "deployment"]);
  const eip712 = asObject(raw.eip712, `${path}.eip712`, ["name", "version"]);
  const actors = asObject(raw.actors, `${path}.actors`, ["admin", "manufacturers", "distributor"]);
  const deployment = asObject(raw.deployment, `${path}.deployment`, ["deployer", "deployerNonce"]);

  if (!Array.isArray(actors.manufacturers) || actors.manufacturers.length === 0) {
    throw new ConfigError(`${path}.actors.manufacturers must be a non-empty array`);
  }

  const profile: MediTraceProfile = {
    name,
    chainId: asInteger(raw.chainId, `${path}.chainId`, 1),
    contractAddress: asAddress(raw.contractAddress, `${path}.contractAddress`),
    eip712: {
      name: asString(eip712.name, `${path}.eip712.name`),
      version: asString(eip712.version, `${path}.eip712.version`),
    },
    actors: {
      admin: asAddress(actors.admin, `${path}.actors.admin`),
      manufacturers: actors.manufacturers.map((address, index) =>
        asAddress(address, `${path}.actors.manufacturers[${index}]`)
      ),
      distributor: asAddress(actors.distributor, `${path}.actors.distributor`),
    },
    deployment: {
      deployer: asAddress(deployment.deployer, `${path}.deployment.deployer`),
      deployerNonce: asInteger(deployment.deployerNonce, `${path}.deployment.deployerNonce`, 0),
    },
  };

  // The configured address must be exactly the one the documented local
  // deployment produces, so it can be reproduced on a fresh node.
  const derived = getContractAddress({
    from: profile.deployment.deployer,
    nonce: BigInt(profile.deployment.deployerNonce),
  });

  if (derived !== profile.contractAddress) {
    throw new ConfigError(
      `${path}.contractAddress ${profile.contractAddress} is not the address ` +
        `created by ${profile.deployment.deployer} at nonce ` +
        `${profile.deployment.deployerNonce} (${derived})`
    );
  }

  return deepFreeze(profile);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }

    Object.freeze(value);
  }

  return value;
}

/** Validates a whole networks.json document. */
export function parseNetworksConfig(raw: unknown): Readonly<Record<string, MediTraceProfile>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConfigError("networks.json must contain an object of profiles");
  }

  const profiles: Record<string, MediTraceProfile> = {};

  for (const [name, value] of Object.entries(raw)) {
    profiles[name] = parseProfile(name, value);
  }

  return Object.freeze(profiles);
}

/**
 * Loads and validates one profile. For online scripts the profile name is
 * the Hardhat network name (e.g. "localhost").
 */
export function loadProfile(name: string, path: string = CONFIG_PATH): MediTraceProfile {
  let raw: unknown;

  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(
      `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const profiles = parseNetworksConfig(raw);
  const profile = profiles[name];

  if (!profile) {
    throw new ConfigError(
      `no profile for network "${name}" in ${path}. ` +
        `Configured networks: ${Object.keys(profiles).join(", ") || "(none)"}. ` +
        `Run online scripts with --network localhost.`
    );
  }

  return profile;
}
