import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { network } from "hardhat";
import { getAddress, getContractAddress, type Address } from "viem";

import {
  ConfigError,
  loadProfile,
  OFFLINE_PROFILE,
  parseNetworksConfig,
  type MediTraceProfile,
} from "../scripts/lib/config.js";
import {
  assertDeployment,
  DeploymentValidationError,
  resolveActor,
} from "../scripts/lib/deployment.js";
import { deployAtConfiguredAddress } from "../scripts/lib/local-deployment.js";
import { TRUSTED_EIP712_DOMAIN } from "../scripts/lib/trusted-domain.js";

// The exact values Issue 1 trusts. They must not change silently.
const ISSUE_1_DOMAIN = {
  name: "MediTrace",
  version: "1",
  chainId: 31337,
  verifyingContract: "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9",
};
const ADMIN: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const MANUFACTURER: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const DISTRIBUTOR: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const OTHER_ADDRESS: Address = "0x5FbDB2315678afecb367f032d93F642f64180aa3";

const BLOCKCHAIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const localhost = loadProfile("localhost");

/** A raw networks.json document for the localhost profile, for mutation. */
function rawLocalhost(): Record<string, any> {
  return JSON.parse(readFileSync(join(BLOCKCHAIN_DIR, "config", "networks.json"), "utf8"));
}

function withProfile(changes: Partial<MediTraceProfile>): MediTraceProfile {
  return { ...localhost, ...changes };
}

const silent = () => {};

describe("Centralized network configuration (Issue 2)", () => {
  describe("localhost profile", () => {
    it("preserves the exact Issue 1 trusted values", () => {
      assert.deepEqual({ ...TRUSTED_EIP712_DOMAIN }, ISSUE_1_DOMAIN);
      assert.equal(OFFLINE_PROFILE, "localhost");
      assert.equal(localhost.chainId, 31337);
      assert.equal(localhost.contractAddress, ISSUE_1_DOMAIN.verifyingContract);
      assert.deepEqual(localhost.eip712, { name: "MediTrace", version: "1" });
      assert.deepEqual(localhost.actors, {
        admin: ADMIN,
        manufacturers: [MANUFACTURER],
        distributor: DISTRIBUTOR,
      });
    });

    it("documents a reproducible deployment: the deployer's contract at nonce 3", () => {
      assert.equal(localhost.deployment.deployer, ADMIN);
      assert.equal(localhost.deployment.deployerNonce, 3);
      assert.equal(getContractAddress({ from: ADMIN, nonce: 3n }), localhost.contractAddress);
    });

    it("is deeply frozen", () => {
      assert.ok(Object.isFrozen(localhost));
      assert.ok(Object.isFrozen(localhost.actors));
      assert.ok(Object.isFrozen(localhost.actors.manufacturers));
      assert.ok(Object.isFrozen(TRUSTED_EIP712_DOMAIN));
    });
  });

  describe("validation", () => {
    const rejects = (mutate: (raw: Record<string, any>) => void, pattern: RegExp) => {
      const raw = rawLocalhost();
      mutate(raw);
      assert.throws(
        () => parseNetworksConfig(raw),
        (error: unknown) => error instanceof ConfigError && pattern.test(error.message)
      );
    };

    it("rejects a contract address the documented deployment cannot produce", () => {
      rejects((raw) => { raw.localhost.contractAddress = OTHER_ADDRESS; }, /is not the address created by/);
      rejects((raw) => { raw.localhost.deployment.deployerNonce = 0; }, /is not the address created by/);
    });

    it("rejects malformed addresses, including bad checksums", () => {
      rejects((raw) => { raw.localhost.contractAddress = "0x123"; }, /contractAddress must be a valid address/);
      rejects((raw) => { raw.localhost.actors.distributor = "0x3C44CDDdB6a900fa2b585dd299e03d12FA4293BC"; }, /distributor must be a valid address/);
      rejects((raw) => { raw.localhost.actors.manufacturers = ["nope"]; }, /manufacturers\[0\] must be a valid address/);
    });

    it("rejects malformed chain IDs and missing or empty values", () => {
      for (const chainId of ["31337", 0, -1, 31337.5, null]) {
        rejects((raw) => { raw.localhost.chainId = chainId; }, /chainId must be an integer >= 1/);
      }

      rejects((raw) => { raw.localhost.actors.manufacturers = []; }, /manufacturers must be a non-empty array/);
      rejects((raw) => { delete raw.localhost.eip712; }, /missing field\(s\): eip712/);
      rejects((raw) => { raw.localhost.eip712.version = ""; }, /eip712.version must be a non-empty string/);
    });

    it("rejects unexpected fields, such as an RPC URL or private key", () => {
      rejects((raw) => { raw.localhost.rpcUrl = "http://127.0.0.1:8545"; }, /unexpected field\(s\): rpcUrl/);
      rejects((raw) => { raw.localhost.actors.privateKey = "0x00"; }, /unexpected field\(s\): privateKey/);
    });

    it("rejects an unknown network instead of falling back to localhost", () => {
      assert.throws(() => loadProfile("default"), /no profile for network "default".*--network localhost/);
      assert.throws(() => loadProfile("sepolia"), /no profile for network "sepolia"/);
    });
  });

  describe("consistency across components", () => {
    it("keeps the indexer .env.example on the localhost deployment", () => {
      const env = Object.fromEntries(
        readFileSync(join(BLOCKCHAIN_DIR, "..", "indexer", ".env.example"), "utf8")
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "" && !line.startsWith("#"))
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
      );

      assert.equal(env.CHAIN_ID, String(localhost.chainId));
      assert.equal(env.CONTRACT_ADDRESS, localhost.contractAddress);
    });

    it("leaves no hard-coded addresses in the blockchain scripts", () => {
      const scriptsDir = join(BLOCKCHAIN_DIR, "scripts");
      const files = readdirSync(scriptsDir, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".ts"));
      const offenders = files.filter((file) =>
        /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/.test(readFileSync(join(scriptsDir, file), "utf8"))
      );

      assert.ok(files.length > 10);
      assert.deepEqual(offenders, []);
    });
  });

  describe("mandatory deployment validation and reproducible local deployment", () => {
    it("deploys MediTrace at the configured address on a fresh chain, idempotently", async () => {
      const { viem } = await network.connect();
      const publicClient = await viem.getPublicClient();

      assert.equal(await publicClient.getTransactionCount({ address: ADMIN }), 0);
      assert.equal(await deployAtConfiguredAddress(viem, localhost, silent), "deployed");
      assert.equal(await publicClient.getTransactionCount({ address: ADMIN }), 4);
      await assertDeployment(publicClient, localhost);

      // Running it again sends nothing.
      assert.equal(await deployAtConfiguredAddress(viem, localhost, silent), "already-deployed");
      assert.equal(await publicClient.getTransactionCount({ address: ADMIN }), 4);

      // The validation rejects any other chain, address or domain.
      await assert.rejects(
        assertDeployment(publicClient, withProfile({ chainId: 1 })),
        /connected chain ID 31337 does not match the configured chain ID 1/
      );
      await assert.rejects(
        assertDeployment(publicClient, withProfile({ contractAddress: OTHER_ADDRESS })),
        /no contract code at 0x5FbDB2315678afecb367f032d93F642f64180aa3/
      );
      await assert.rejects(
        assertDeployment(publicClient, withProfile({ eip712: { name: "MediTrace", version: "2" } })),
        /version "1" \(expected "2"\)/
      );
      await assert.rejects(
        assertDeployment(publicClient, withProfile({ contractAddress: ADMIN })),
        /no contract code/
      );
    });

    it("rejects code at the configured address that is not a MediTrace deployment", async () => {
      const { viem } = await network.connect();
      const publicClient = await viem.getPublicClient();
      const testClient = await viem.getTestClient();

      // Arbitrary non-MediTrace code (a single STOP opcode).
      await testClient.setCode({ address: localhost.contractAddress, bytecode: "0x00" });

      await assert.rejects(
        assertDeployment(publicClient, localhost),
        /does not expose eip712Domain\(\); it is not a MediTrace deployment/
      );
      await assert.rejects(
        deployAtConfiguredAddress(viem, localhost, silent),
        /does not expose eip712Domain\(\)/
      );
    });

    it("rejects a genuine MediTrace deployment at another address", async () => {
      const { viem } = await network.connect();
      const publicClient = await viem.getPublicClient();

      // A fresh deployment lands at the deployer's nonce 0 (0x5FbDB...),
      // which is not interchangeable with the configured address.
      const other = await viem.deployContract("MediTrace");
      assert.equal(getAddress(other.address), OTHER_ADDRESS);

      await assert.rejects(
        assertDeployment(publicClient, localhost),
        /no contract code at 0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9/
      );
    });

    it("refuses to deploy when the deployer has already used the configured nonce", async () => {
      const { viem } = await network.connect();
      const publicClient = await viem.getPublicClient();
      const [admin] = await viem.getWalletClients();

      for (let i = 0; i < 4; i += 1) {
        const hash = await admin.sendTransaction({ account: admin.account, to: ADMIN, value: 0n });
        await publicClient.waitForTransactionReceipt({ hash });
      }

      await assert.rejects(
        deployAtConfiguredAddress(viem, localhost, silent),
        (error: unknown) =>
          error instanceof DeploymentValidationError &&
          /is at nonce 4, past the configured deployment nonce 3/.test(error.message)
      );
      assert.equal(await publicClient.getCode({ address: localhost.contractAddress }), undefined);
    });

    it("refuses to deploy on a chain that is not the configured local chain", async () => {
      const { viem } = await network.connect();

      await assert.rejects(
        deployAtConfiguredAddress(viem, withProfile({ chainId: 1 }), silent),
        /only for local development chains/
      );
    });

    it("selects actor wallets by configured address, not by position", async () => {
      const { viem } = await network.connect();
      const wallets = await viem.getWalletClients();
      const reversed = [...wallets].reverse();

      assert.equal(getAddress(resolveActor(reversed, MANUFACTURER, "manufacturer").account.address), MANUFACTURER);
      assert.equal(getAddress(resolveActor(wallets, DISTRIBUTOR.toLowerCase() as Address, "distributor").account.address), DISTRIBUTOR);
      assert.throws(
        () => resolveActor(wallets.slice(0, 1), DISTRIBUTOR, "distributor"),
        /no wallet available for the configured distributor/
      );
    });
  });
});
