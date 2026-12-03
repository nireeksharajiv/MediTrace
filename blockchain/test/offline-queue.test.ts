import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  buildReceiptEvent,
  EVENTS_FILE,
  JOURNAL_FILE,
  LOCK_FILE,
  NONCES_FILE,
  OfflineStoreCorruptError,
  OfflineStoreLockedError,
  receiptEventId,
  SimulatedCrash,
  withOfflineStore,
  type CommitFaultPoint,
  type PendingEvent,
  type UsedNonce,
} from "../scripts/lib/offline-store.js";
import {
  TRANSFER_AUTHORIZATION_TYPES,
  TRUSTED_EIP712_DOMAIN,
} from "../scripts/lib/trusted-domain.js";

// Public Hardhat development account #1 (manufacturer). Test-only key,
// already present in hardhat.config.ts; never use on a real network.
const manufacturer = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
);
const DISTRIBUTOR: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

const SCRIPTS_DIR = fileURLToPath(new URL("../scripts/", import.meta.url));
const TSX_CLI = fileURLToPath(import.meta.resolve("tsx/cli"));

async function withWorkspace<T>(fn: (dir: string, data: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "meditrace-queue-"));

  try {
    await mkdir(join(dir, "packets"));
    await mkdir(join(dir, "data"));
    return await fn(dir, join(dir, "data"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runScript(script: string, cwd: string) {
  const result = spawnSync(process.execPath, [TSX_CLI, join(SCRIPTS_DIR, script)], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
  });

  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

const nonceRecord = (nonce: number, acceptedAt = "2026-01-01T00:00:00.000Z"): UsedNonce => ({
  manufacturer: manufacturer.address,
  nonce: String(nonce),
  serialNumber: `SN${nonce}`,
  acceptedAt,
});

const receipt = (nonce: number): PendingEvent =>
  buildReceiptEvent({
    gtin: "08901234560013",
    serialNumber: `SN${nonce}`,
    batchNumber: "BAT2026001",
    manufacturer: manufacturer.address,
    distributor: DISTRIBUTOR,
    nonce: BigInt(nonce),
    chainId: TRUSTED_EIP712_DOMAIN.chainId,
    contractAddress: TRUSTED_EIP712_DOMAIN.verifyingContract,
    receiptTimestamp: "2026-01-01T00:00:00.000Z",
  });

const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8"));

/** Signed packet in the create-authorization-packet.ts format. */
async function makePacket(expiresAt: bigint, nonce = 9001n) {
  const authorization = {
    gtin: "08901234560013",
    serialNumber: "SN100005",
    batchNumber: "BAT2026001",
    manufacturer: manufacturer.address,
    distributor: DISTRIBUTOR,
    nonce,
    expiresAt,
  };

  const signature = await manufacturer.signTypedData({
    domain: TRUSTED_EIP712_DOMAIN,
    types: TRANSFER_AUTHORIZATION_TYPES,
    primaryType: "TransferAuthorization",
    message: authorization,
  });

  return {
    packetVersion: "1.0",
    protocol: "MediTrace-EIP712",
    domain: { ...TRUSTED_EIP712_DOMAIN },
    authorization: {
      ...authorization,
      nonce: authorization.nonce.toString(),
      expiresAt: authorization.expiresAt.toString(),
    },
    signature,
    createdAt: new Date().toISOString(),
  };
}

const inOneHour = () => BigInt(Math.floor(Date.now() / 1000) + 3600);

describe("Offline queue reliability (Issue 3)", () => {
  describe("atomic commits and crash recovery", () => {
    it("commits the nonce and its receipt together and leaves no temporary files", async () => {
      await withWorkspace(async (_dir, data) => {
        await withOfflineStore(data, (store) =>
          store.commit({ nonces: [nonceRecord(1)], events: [receipt(1)] })
        );

        assert.deepEqual(await readJson(join(data, NONCES_FILE)), [nonceRecord(1)]);
        assert.equal((await readJson(join(data, EVENTS_FILE)))[0].eventId, receiptEventId(manufacturer.address, 1n));
        assert.deepEqual((await readdir(data)).sort(), [EVENTS_FILE, NONCES_FILE].sort());
      });
    });

    for (const point of ["after-journal", "after-first-file"] as CommitFaultPoint[]) {
      it(`completes a commit interrupted ${point} on the next access`, async () => {
        await withWorkspace(async (_dir, data) => {
          await assert.rejects(
            withOfflineStore(
              data,
              (store) => store.commit({ nonces: [nonceRecord(1)], events: [receipt(1)] }),
              { faultAt: point }
            ),
            SimulatedCrash
          );

          // The crash window: the journal holds the commit, and at most the
          // nonce file has been written. The receipt is not on disk yet.
          assert.ok(existsSync(join(data, JOURNAL_FILE)));
          assert.equal(existsSync(join(data, EVENTS_FILE)), false);
          // The lock was released even though the commit failed.
          assert.equal(existsSync(join(data, LOCK_FILE)), false);

          const state = await withOfflineStore(data, async (store) => ({
            recovered: store.recovered,
            nonces: store.nonces,
            events: store.events,
          }));

          assert.equal(state.recovered, true);
          assert.deepEqual(state.nonces, [nonceRecord(1)]);
          assert.equal(state.events.length, 1);
          assert.equal(state.events[0]!.status, "PENDING_SYNC");
          assert.equal(existsSync(join(data, JOURNAL_FILE)), false);
        });
      });
    }

    it("removes temporary files left by an interrupted write without touching the data", async () => {
      await withWorkspace(async (_dir, data) => {
        const nonces = JSON.stringify([nonceRecord(1)], null, 2);
        await writeFile(join(data, NONCES_FILE), nonces);
        await writeFile(join(data, `${EVENTS_FILE}.123.abc.tmp`), "[{\"half");
        await writeFile(join(data, `${NONCES_FILE}.tmp`), "[");

        const count = await withOfflineStore(data, async (store) => store.nonces.length);

        assert.equal(count, 1);
        assert.equal(await readFile(join(data, NONCES_FILE), "utf8"), nonces);
        assert.deepEqual(await readdir(data), [NONCES_FILE]);
      });
    });
  });

  describe("locking", () => {
    it("serializes concurrent updates so none is lost", async () => {
      await withWorkspace(async (_dir, data) => {
        await Promise.all(
          Array.from({ length: 12 }, (_, index) =>
            withOfflineStore(data, (store) =>
              store.commit({ events: [...store.events, receipt(index + 1)] })
            )
          )
        );

        const events = await readJson(join(data, EVENTS_FILE));
        assert.equal(events.length, 12);
        assert.equal(new Set(events.map((event: PendingEvent) => event.eventId)).size, 12);
      });
    });

    it("waits for a live lock holder and then reports it clearly", async () => {
      await withWorkspace(async (_dir, data) => {
        const lock = JSON.stringify({ pid: process.pid, host: hostname(), token: "other", createdAt: "now" });
        await writeFile(join(data, LOCK_FILE), lock);

        await assert.rejects(
          withOfflineStore(data, async () => {}, { lockTimeoutMs: 150 }),
          (error: unknown) =>
            error instanceof OfflineStoreLockedError && /locked by another process \(pid \d+/.test(error.message)
        );

        // Someone else's lock is never removed.
        assert.equal(await readFile(join(data, LOCK_FILE), "utf8"), lock);
      });
    });

    it("takes over a lock left by a process that has exited", async () => {
      await withWorkspace(async (_dir, data) => {
        const exited = spawnSync(process.execPath, ["-e", ""]);
        await writeFile(
          join(data, LOCK_FILE),
          JSON.stringify({ pid: exited.pid, host: hostname(), token: "dead", createdAt: "then" })
        );

        await withOfflineStore(data, (store) => store.commit({ nonces: [nonceRecord(1)] }), {
          lockTimeoutMs: 150,
        });

        assert.equal(existsSync(join(data, LOCK_FILE)), false);
        assert.equal((await readJson(join(data, NONCES_FILE))).length, 1);
      });
    });
  });

  describe("malformed files are reported and never overwritten", () => {
    const valid = JSON.stringify([nonceRecord(1)]);
    const cases: Array<{ name: string; file: string; content: string; message: RegExp }> = [
      { name: "invalid JSON", file: EVENTS_FILE, content: "[{\"eventId\":", message: /invalid JSON/ },
      { name: "an empty file", file: NONCES_FILE, content: "", message: /invalid JSON/ },
      { name: "a non-array", file: EVENTS_FILE, content: "{}", message: /expected a JSON array/ },
      { name: "a malformed nonce entry", file: NONCES_FILE, content: JSON.stringify([{ ...nonceRecord(1), nonce: 7 }]), message: /entry 0.nonce must be/ },
      { name: "a repeated nonce", file: NONCES_FILE, content: JSON.stringify([nonceRecord(1), nonceRecord(1)]), message: /repeats nonce/ },
      { name: "an unknown event status", file: EVENTS_FILE, content: JSON.stringify([{ ...receipt(1), status: "DONE" }]), message: /status must be one of/ },
      { name: "a submission record on an event that is not SYNCING", file: EVENTS_FILE, content: JSON.stringify([{ ...receipt(1), submission: { from: DISTRIBUTOR, nonce: 0 } }]), message: /has a submission but status PENDING_SYNC/ },
      { name: "a malformed submission nonce", file: EVENTS_FILE, content: JSON.stringify([{ ...receipt(1), status: "SYNCING", submission: { from: DISTRIBUTOR, nonce: "0" } }]), message: /submission.nonce must be a non-negative integer/ },
      { name: "a repeated event", file: EVENTS_FILE, content: JSON.stringify([receipt(1), receipt(1)]), message: /repeats eventId/ },
      { name: "a malformed journal", file: JOURNAL_FILE, content: "{\"version\":1,\"files\":{\"used-nonces.json\":\"[\"}}", message: /invalid JSON/ },
    ];

    for (const testCase of cases) {
      it(`rejects ${testCase.name}`, async () => {
        await withWorkspace(async (_dir, data) => {
          if (testCase.file !== NONCES_FILE) {
            await writeFile(join(data, NONCES_FILE), valid);
          }
          await writeFile(join(data, testCase.file), testCase.content);

          await assert.rejects(
            withOfflineStore(data, (store) => store.commit({ nonces: [] })),
            (error: unknown) => error instanceof OfflineStoreCorruptError && testCase.message.test(error.message)
          );

          assert.equal(await readFile(join(data, testCase.file), "utf8"), testCase.content);
          if (testCase.file !== NONCES_FILE) {
            assert.equal(await readFile(join(data, NONCES_FILE), "utf8"), valid);
          }
          assert.equal(existsSync(join(data, LOCK_FILE)), false);
        });
      });
    }

    it("refuses to commit malformed data", async () => {
      await withWorkspace(async (_dir, data) => {
        await assert.rejects(
          withOfflineStore(data, (store) =>
            store.commit({ events: [{ ...receipt(1), chainId: 0 }] })
          ),
          /chainId must be a positive integer/
        );
        assert.deepEqual(await readdir(data), []);
      });
    });
  });

  describe("offline scripts", () => {
    it("verify stores the nonce and queues its receipt in one step; record and retries create no duplicate", async () => {
      await withWorkspace(async (dir, data) => {
        await writeFile(join(dir, "packets", "authorization-SN100005.json"), JSON.stringify(await makePacket(inOneHour())));

        const verify = runScript("verify-offline-packet.ts", dir);
        assert.equal(verify.status, 0, verify.output);

        const nonces = await readJson(join(data, NONCES_FILE));
        const events = await readJson(join(data, EVENTS_FILE));
        assert.equal(nonces.length, 1);
        assert.equal(events.length, 1);
        assert.equal(events[0].status, "PENDING_SYNC");
        assert.equal(events[0].eventId, receiptEventId(manufacturer.address, 9001n));
        assert.equal(events[0].receiptTimestamp, nonces[0].acceptedAt);

        const queue = await readFile(join(data, EVENTS_FILE), "utf8");

        for (let run = 0; run < 2; run += 1) {
          const record = runScript("record-offline-receipt.ts", dir);
          assert.equal(record.status, 0, record.output);
          assert.match(record.output, /already queued; nothing was changed/);
        }

        const replay = runScript("verify-offline-packet.ts", dir);
        assert.equal(replay.status, 1, replay.output);
        assert.match(replay.output, /REPLAY REJECTED/);

        assert.equal(await readFile(join(data, EVENTS_FILE), "utf8"), queue);
        assert.deepEqual((await readdir(data)).sort(), [NONCES_FILE, EVENTS_FILE].sort());
      });
    });

    it("recovers a receipt for a nonce accepted without one, even after the packet has expired", async () => {
      await withWorkspace(async (dir, data) => {
        // Accepted 2 hours ago, valid until 1 hour ago: the state an
        // earlier version left if it stopped before queuing the receipt.
        const now = Math.floor(Date.now() / 1000);
        const acceptedAt = new Date((now - 7200) * 1000).toISOString();
        await writeFile(join(dir, "packets", "authorization-SN100005.json"), JSON.stringify(await makePacket(BigInt(now - 3600))));
        await writeFile(
          join(data, NONCES_FILE),
          JSON.stringify([{ manufacturer: manufacturer.address, nonce: "9001", serialNumber: "SN100005", acceptedAt }])
        );

        // The verifier cannot accept it again: the receipt would be lost.
        const verify = runScript("verify-offline-packet.ts", dir);
        assert.equal(verify.status, 1, verify.output);

        const record = runScript("record-offline-receipt.ts", dir);
        assert.equal(record.status, 0, record.output);
        assert.match(record.output, /Receipt recorded/);

        const events = await readJson(join(data, EVENTS_FILE));
        assert.equal(events.length, 1);
        assert.equal(events[0].status, "PENDING_SYNC");
        assert.equal(events[0].receiptTimestamp, acceptedAt);
      });
    });

    it("record refuses an authorization that had already expired when it was accepted", async () => {
      await withWorkspace(async (dir, data) => {
        const now = Math.floor(Date.now() / 1000);
        await writeFile(join(dir, "packets", "authorization-SN100005.json"), JSON.stringify(await makePacket(BigInt(now - 3600))));
        await writeFile(
          join(data, NONCES_FILE),
          JSON.stringify([{ manufacturer: manufacturer.address, nonce: "9001", serialNumber: "SN100005", acceptedAt: new Date().toISOString() }])
        );

        const record = runScript("record-offline-receipt.ts", dir);
        assert.equal(record.status, 1, record.output);
        assert.match(record.output, /Authorization expired/);
        assert.equal(existsSync(join(data, EVENTS_FILE)), false);
      });
    });

    it("verify refuses to create a second receipt when the receipt exists without its nonce", async () => {
      await withWorkspace(async (dir, data) => {
        await writeFile(join(dir, "packets", "authorization-SN100005.json"), JSON.stringify(await makePacket(inOneHour())));
        const existing = JSON.stringify([{ ...receipt(9001), serialNumber: "SN100005" }]);
        await writeFile(join(data, EVENTS_FILE), existing);

        const verify = runScript("verify-offline-packet.ts", dir);
        assert.equal(verify.status, 1, verify.output);
        assert.match(verify.output, /Receipt event already exists with status: PENDING_SYNC, but its nonce is missing/);
        assert.equal(await readFile(join(data, EVENTS_FILE), "utf8"), existing);
        assert.equal(existsSync(join(data, NONCES_FILE)), false);
      });
    });

    it("verify completes an interrupted commit before checking the nonce", async () => {
      await withWorkspace(async (dir, data) => {
        await writeFile(join(dir, "packets", "authorization-SN100005.json"), JSON.stringify(await makePacket(inOneHour())));

        // A previous verify of this packet stopped after writing the journal.
        const accepted = { manufacturer: manufacturer.address, nonce: "9001", serialNumber: "SN100005", acceptedAt: new Date().toISOString() };
        await assert.rejects(
          withOfflineStore(
            data,
            (store) => store.commit({ nonces: [accepted], events: [{ ...receipt(9001), serialNumber: "SN100005" }] }),
            { faultAt: "after-journal" }
          ),
          SimulatedCrash
        );

        const verify = runScript("verify-offline-packet.ts", dir);
        assert.equal(verify.status, 1, verify.output);
        assert.match(verify.output, /REPLAY REJECTED/);

        assert.equal((await readJson(join(data, EVENTS_FILE))).length, 1);
        assert.equal(existsSync(join(data, JOURNAL_FILE)), false);
      });
    });

    it("record reports a malformed queue and leaves it unchanged", async () => {
      await withWorkspace(async (dir, data) => {
        await writeFile(join(dir, "packets", "authorization-SN100005.json"), JSON.stringify(await makePacket(inOneHour())));
        await writeFile(join(data, NONCES_FILE), JSON.stringify([{ manufacturer: manufacturer.address, nonce: "9001", serialNumber: "SN100005", acceptedAt: new Date().toISOString() }]));
        await writeFile(join(data, EVENTS_FILE), "[{");

        const record = runScript("record-offline-receipt.ts", dir);
        assert.equal(record.status, 1, record.output);
        assert.match(record.output, /pending-events\.json is malformed: invalid JSON/);
        assert.equal(await readFile(join(data, EVENTS_FILE), "utf8"), "[{");
      });
    });
  });
});
