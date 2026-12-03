import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { recoverTypedDataAddress, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  assertTrustedDomain,
  TRANSFER_AUTHORIZATION_TYPES,
  TRUSTED_EIP712_DOMAIN,
  UntrustedDomainError,
} from "../scripts/lib/trusted-domain.js";

// Public Hardhat development account #1 (manufacturer). Test-only key,
// already present in hardhat.config.ts; never use on a real network.
const manufacturer = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
);

// Public Hardhat development account #2 (local distributor).
const DISTRIBUTOR: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

const OTHER_CONTRACT: Address = "0x5FbDB2315678afecb367f032d93F642f64180aa3";

const SCRIPTS_DIR = fileURLToPath(new URL("../scripts/", import.meta.url));
const TSX_CLI = fileURLToPath(import.meta.resolve("tsx/cli"));

type Domain = Record<string, unknown>;

const trusted = (): Domain => ({ ...TRUSTED_EIP712_DOMAIN });

function expectUntrusted(domain: unknown, pattern: RegExp) {
  assert.throws(
    () => assertTrustedDomain(domain),
    (error: unknown) =>
      error instanceof UntrustedDomainError && pattern.test(error.message)
  );
}

/**
 * Builds a packet in the format written by create-authorization-packet.ts.
 * signDomain is what the manufacturer actually signed; packetDomain is what
 * the packet claims (defaults to signDomain).
 */
async function makePacket(signDomain: Domain, packetDomain: Domain = signDomain) {
  const authorization = {
    gtin: "08901234560013",
    serialNumber: "SN100005",
    batchNumber: "BAT2026001",
    manufacturer: manufacturer.address,
    distributor: DISTRIBUTOR,
    nonce: 9001n,
    expiresAt: BigInt(Math.floor(Date.now() / 1000) + 3600),
  };

  const signature = await manufacturer.signTypedData({
    domain: signDomain as Parameters<typeof manufacturer.signTypedData>[0]["domain"],
    types: TRANSFER_AUTHORIZATION_TYPES,
    primaryType: "TransferAuthorization",
    message: authorization,
  });

  return {
    packetVersion: "1.0",
    protocol: "MediTrace-EIP712",
    domain: packetDomain,
    authorization: {
      ...authorization,
      nonce: authorization.nonce.toString(),
      expiresAt: authorization.expiresAt.toString(),
    },
    signature,
    createdAt: new Date().toISOString(),
  };
}

/** Runs an offline script with a temporary working directory. */
function runScript(script: string, cwd: string) {
  const result = spawnSync(
    process.execPath,
    [TSX_CLI, join(SCRIPTS_DIR, script)],
    { cwd, encoding: "utf8", timeout: 60_000 }
  );

  return {
    status: result.status,
    output: `${result.stdout}\n${result.stderr}`,
  };
}

async function withWorkspace<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "meditrace-domain-"));

  try {
    await mkdir(join(dir, "packets"));
    await mkdir(join(dir, "data"));
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const paths = (dir: string) => ({
  packet: join(dir, "packets", "authorization-SN100005.json"),
  nonces: join(dir, "data", "used-nonces.json"),
  events: join(dir, "data", "pending-events.json"),
});

describe("Offline EIP-712 domain validation (Issue 1)", () => {
  describe("assertTrustedDomain", () => {
    it("accepts the trusted domain and returns the trusted values", () => {
      assert.deepEqual(assertTrustedDomain(trusted()), { ...TRUSTED_EIP712_DOMAIN });
    });

    it("accepts a decimal-string chainId and a differently cased contract address", () => {
      const result = assertTrustedDomain({
        ...trusted(),
        chainId: "31337",
        verifyingContract: TRUSTED_EIP712_DOMAIN.verifyingContract.toLowerCase(),
      });

      assert.equal(result.chainId, 31337);
      assert.equal(result.verifyingContract, TRUSTED_EIP712_DOMAIN.verifyingContract);
    });

    it("rejects a wrong chainId", () => {
      expectUntrusted({ ...trusted(), chainId: 1 }, /chainId must be 31337, got 1/);
    });

    it("rejects a wrong verifyingContract", () => {
      expectUntrusted(
        { ...trusted(), verifyingContract: OTHER_CONTRACT },
        /verifyingContract must be/
      );
    });

    it("rejects a wrong name or version", () => {
      expectUntrusted({ ...trusted(), name: "MediTrace2" }, /name must be "MediTrace"/);
      expectUntrusted({ ...trusted(), version: "2" }, /version must be "1"/);
    });

    it("rejects malformed chainId values instead of coercing them", () => {
      for (const chainId of ["0x7a69", "abc", "", " 31337", "31337.0", "-1", -1, 0, 31337.5, null, undefined, true]) {
        expectUntrusted({ ...trusted(), chainId }, /chainId must be a positive decimal integer/);
      }
    });

    it("rejects malformed verifyingContract values", () => {
      for (const verifyingContract of ["0x123", "not-an-address", 42, null, undefined]) {
        expectUntrusted({ ...trusted(), verifyingContract }, /verifyingContract is not a valid address/);
      }
    });

    it("rejects a missing domain and unexpected domain fields", () => {
      for (const domain of [undefined, null, "MediTrace", [], 31337]) {
        expectUntrusted(domain, /domain is missing or not an object/);
      }

      expectUntrusted({ ...trusted(), salt: "0x01" }, /unexpected field\(s\): salt/);
    });
  });

  describe("signature recovery with the trusted domain", () => {
    it("recovers the manufacturer for a packet signed for the trusted domain", async () => {
      const packet = await makePacket(trusted());

      const recovered = await recoverTypedDataAddress({
        domain: assertTrustedDomain(packet.domain),
        types: TRANSFER_AUTHORIZATION_TYPES,
        primaryType: "TransferAuthorization",
        message: {
          ...packet.authorization,
          manufacturer: packet.authorization.manufacturer as Address,
          distributor: packet.authorization.distributor as Address,
          nonce: BigInt(packet.authorization.nonce),
          expiresAt: BigInt(packet.authorization.expiresAt),
        },
        signature: packet.signature,
      });

      assert.equal(recovered, manufacturer.address);
    });

    it("does not recover the manufacturer when the packet claims the trusted domain but was signed for another contract", async () => {
      const packet = await makePacket(
        { ...trusted(), verifyingContract: OTHER_CONTRACT },
        trusted()
      );

      const recovered = await recoverTypedDataAddress({
        domain: assertTrustedDomain(packet.domain),
        types: TRANSFER_AUTHORIZATION_TYPES,
        primaryType: "TransferAuthorization",
        message: {
          ...packet.authorization,
          manufacturer: packet.authorization.manufacturer as Address,
          distributor: packet.authorization.distributor as Address,
          nonce: BigInt(packet.authorization.nonce),
          expiresAt: BigInt(packet.authorization.expiresAt),
        },
        signature: packet.signature,
      });

      assert.notEqual(recovered, manufacturer.address);
    });
  });

  describe("offline scripts (run in a temporary working directory)", () => {
    it("still accepts a valid packet: verify stores the nonce, record queues a trusted event", async () => {
      await withWorkspace(async (dir) => {
        const p = paths(dir);
        await writeFile(p.packet, JSON.stringify(await makePacket(trusted()), null, 2));

        const verify = runScript("verify-offline-packet.ts", dir);
        assert.equal(verify.status, 0, verify.output);
        assert.match(verify.output, /SUCCESS: Offline authorization accepted and stored!/);

        const nonces = JSON.parse(await readFile(p.nonces, "utf8"));
        assert.equal(nonces.length, 1);
        assert.equal(nonces[0].nonce, "9001");

        const record = runScript("record-offline-receipt.ts", dir);
        assert.equal(record.status, 0, record.output);

        const events = JSON.parse(await readFile(p.events, "utf8"));
        assert.equal(events.length, 1);
        assert.equal(events[0].status, "PENDING_SYNC");
        assert.equal(events[0].chainId, TRUSTED_EIP712_DOMAIN.chainId);
        assert.equal(events[0].contractAddress, TRUSTED_EIP712_DOMAIN.verifyingContract);
      });
    });

    const rejectedCases: Array<{
      name: string;
      packet: () => ReturnType<typeof makePacket>;
      message: RegExp;
    }> = [
      {
        name: "genuinely signed for another chain",
        packet: () => makePacket({ ...trusted(), chainId: 1 }),
        message: /Untrusted EIP-712 domain: chainId must be 31337, got 1/,
      },
      {
        name: "genuinely signed for another contract",
        packet: () => makePacket({ ...trusted(), verifyingContract: OTHER_CONTRACT }),
        message: /Untrusted EIP-712 domain: verifyingContract must be/,
      },
      {
        name: "genuinely signed with another domain name",
        packet: () => makePacket({ ...trusted(), name: "NotMediTrace" }),
        message: /Untrusted EIP-712 domain: name must be/,
      },
      {
        name: "genuinely signed with another domain version",
        packet: () => makePacket({ ...trusted(), version: "2" }),
        message: /Untrusted EIP-712 domain: version must be/,
      },
      {
        name: "carrying a hex chainId",
        packet: async () => ({ ...(await makePacket(trusted())), domain: { ...trusted(), chainId: "0x7a69" } }),
        message: /Untrusted EIP-712 domain: chainId must be a positive decimal integer/,
      },
      {
        name: "claiming the trusted domain but signed for another contract",
        packet: () => makePacket({ ...trusted(), verifyingContract: OTHER_CONTRACT }, trusted()),
        message: /Invalid manufacturer signature/,
      },
    ];

    for (const testCase of rejectedCases) {
      it(`rejects a packet ${testCase.name} and leaves the nonce database and queue untouched`, async () => {
        await withWorkspace(async (dir) => {
          const p = paths(dir);
          await writeFile(p.packet, JSON.stringify(await testCase.packet(), null, 2));

          // verify-offline-packet.ts: an existing nonce database must not change.
          const existingNonces = JSON.stringify([
            { manufacturer: manufacturer.address, nonce: "1", serialNumber: "SN000001", acceptedAt: "2026-01-01T00:00:00.000Z" },
          ], null, 2);
          await writeFile(p.nonces, existingNonces);

          const verify = runScript("verify-offline-packet.ts", dir);
          assert.equal(verify.status, 1, verify.output);
          assert.match(verify.output, testCase.message);
          assert.equal(await readFile(p.nonces, "utf8"), existingNonces);
          assert.equal(existsSync(p.events), false);

          // record-offline-receipt.ts: even with the nonce already marked as
          // accepted, the domain check must stop the event being queued.
          const acceptedNonces = JSON.stringify([
            { manufacturer: manufacturer.address, nonce: "9001", serialNumber: "SN100005", acceptedAt: "2026-01-01T00:00:00.000Z" },
          ], null, 2);
          await writeFile(p.nonces, acceptedNonces);
          await writeFile(p.events, "[]");

          const record = runScript("record-offline-receipt.ts", dir);
          assert.equal(record.status, 1, record.output);
          assert.match(record.output, testCase.message);
          assert.equal(await readFile(p.events, "utf8"), "[]");
          assert.equal(await readFile(p.nonces, "utf8"), acceptedNonces);
        });
      });
    }
  });
});
