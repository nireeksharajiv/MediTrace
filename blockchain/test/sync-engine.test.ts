import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { network } from "hardhat";
import { getAddress, HttpRequestError, type Address, type Hash } from "viem";

import { loadProfile } from "../scripts/lib/config.js";
import { resolveActor } from "../scripts/lib/deployment.js";
import { deployAtConfiguredAddress } from "../scripts/lib/local-deployment.js";
import {
  buildReceiptEvent,
  EVENTS_FILE,
  withOfflineStore,
  type PendingEvent,
} from "../scripts/lib/offline-store.js";
import {
  classifyError,
  CONTRACT_NAME,
  SimulatedSyncCrash,
  syncPendingEvents,
  type SyncContext,
  type SyncEvent,
  type SyncFaultPoint,
  type SyncOptions,
  type SyncPublicClient,
} from "../scripts/lib/sync-engine.js";

const localhost = loadProfile("localhost");
const silent = () => {};

const GTIN = "08901234560013";
const BATCH = "BAT2026001";
const EXPIRY = "2028-01-14";

interface SetupOptions {
  register?: boolean;
  dispatch?: boolean;
  serial?: string;
}

/** Fresh chain with MediTrace at the configured address and roles set. */
async function setup({ register = true, dispatch = true, serial = "SN100005" }: SetupOptions = {}) {
  const { viem } = await network.connect();
  await deployAtConfiguredAddress(viem, localhost, silent);

  const publicClient = await viem.getPublicClient();
  const testClient = await viem.getTestClient();
  const wallets = await viem.getWalletClients();
  const admin = resolveActor(wallets, localhost.actors.admin, "admin");
  const manufacturer = resolveActor(wallets, localhost.actors.manufacturers[0]!, "manufacturer");
  const distributor = resolveActor(wallets, localhost.actors.distributor, "distributor");
  const otherDistributor = wallets[3]!;

  const as = (wallet: typeof admin) =>
    viem.getContractAt(CONTRACT_NAME, localhost.contractAddress, { client: { wallet } });

  const asAdmin = await as(admin);
  const asManufacturer = await as(manufacturer);
  const asDistributor = await as(distributor);

  await asAdmin.write.authorizeManufacturer([manufacturer.account.address]);
  await asAdmin.write.authorizeDistributor([distributor.account.address]);
  await asAdmin.write.authorizeDistributor([otherDistributor.account.address]);

  if (register) {
    await asManufacturer.write.registerMedicine([GTIN, serial, BATCH, EXPIRY]);
  }
  if (register && dispatch) {
    await asManufacturer.write.dispatchMedicine([GTIN, serial, distributor.account.address]);
  }

  const context: SyncContext = { publicClient, distributor, profile: localhost, abi: asAdmin.abi };

  const receipts = async () => {
    const [normal, held] = await Promise.all([
      publicClient.getContractEvents({ address: localhost.contractAddress, abi: asAdmin.abi, eventName: "MedicineReceived", fromBlock: 0n }),
      publicClient.getContractEvents({ address: localhost.contractAddress, abi: asAdmin.abi, eventName: "MedicineReceivedUnderSafetyHold", fromBlock: 0n }),
    ]);
    return [...normal, ...held];
  };

  const nonceOf = (blockTag: "latest" | "pending" = "latest") =>
    publicClient.getTransactionCount({ address: distributor.account.address, blockTag });

  return {
    viem, publicClient, testClient, context, distributor, otherDistributor,
    asAdmin, asManufacturer, asDistributor, receipts, nonceOf, serial,
  };
}

function receiptEvent(serial = "SN100005", overrides: Partial<PendingEvent> = {}): PendingEvent {
  return {
    ...buildReceiptEvent({
      gtin: GTIN,
      serialNumber: serial,
      batchNumber: BATCH,
      manufacturer: localhost.actors.manufacturers[0]!,
      distributor: localhost.actors.distributor,
      nonce: 9001n,
      chainId: localhost.chainId,
      contractAddress: localhost.contractAddress,
      receiptTimestamp: new Date().toISOString(),
    }),
    ...overrides,
  };
}

async function withQueue<T>(events: PendingEvent[], fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "meditrace-sync-"));
  try {
    await withOfflineStore(dir, (store) => store.commit({ events }));
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const sync = (dir: string, context: SyncContext, options: SyncOptions = {}) =>
  withOfflineStore(dir, (store) =>
    syncPendingEvents(store, context, { log: silent, retryDelayMs: 1, ...options })
  );

const queued = async (dir: string): Promise<SyncEvent[]> =>
  JSON.parse(await readFile(join(dir, EVENTS_FILE), "utf8"));

const first = async (dir: string) => (await queued(dir))[0]!;

/** A public client whose given method fails like an unreachable RPC. */
function flaky(client: SyncPublicClient, method: string, failures: number): SyncPublicClient {
  let remaining = failures;
  return new Proxy(client, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property !== method || typeof value !== "function") {
        return value;
      }
      return async (...args: unknown[]) => {
        if (remaining > 0) {
          remaining -= 1;
          throw new HttpRequestError({ url: "http://127.0.0.1:8545", details: "fetch failed" });
        }
        return value.apply(target, args);
      };
    },
  });
}

describe("Blockchain synchronization reliability (Issue 4)", () => {
  describe("submission and confirmation", () => {
    it("confirms a receipt once and records its transaction hash and block", async () => {
      const chain = await setup();
      await withQueue([receiptEvent()], async (dir) => {
        const summary = await sync(dir, chain.context);
        assert.equal(summary.confirmed, 1);

        const event = await first(dir);
        const [log] = await chain.receipts();
        assert.equal(event.status, "CONFIRMED");
        assert.equal(event.confirmedBy, "SUBMISSION");
        assert.equal(event.transactionHash, log!.transactionHash);
        assert.equal(event.blockNumber, Number(log!.blockNumber));
        assert.equal(event.submission, undefined);

        // Nothing is re-sent on later runs.
        assert.equal((await sync(dir, chain.context)).processed, 0);
        assert.equal((await chain.receipts()).length, 1);
        assert.equal(await chain.nonceOf(), 1);
      });
    });
  });

  describe("crash recovery without duplicate submission", () => {
    const cases: Array<{ point: SyncFaultPoint; mined: boolean; confirmedBy: string }> = [
      // Nonce recorded, nothing broadcast: the next run sends it.
      { point: "after-intent", mined: false, confirmedBy: "SUBMISSION" },
      // Broadcast and mined, hash never saved: reconciled from the chain.
      { point: "after-broadcast", mined: true, confirmedBy: "RECONCILED" },
      // Hash saved: the next run finds its receipt.
      { point: "after-hash", mined: true, confirmedBy: "SUBMISSION" },
    ];

    for (const testCase of cases) {
      it(`recovers from a crash ${testCase.point} and sends exactly one transaction`, async () => {
        const chain = await setup();
        await withQueue([receiptEvent()], async (dir) => {
          await assert.rejects(sync(dir, chain.context, { faultAt: testCase.point }), SimulatedSyncCrash);

          const interrupted = await first(dir);
          assert.equal(interrupted.status, "SYNCING");
          assert.equal(interrupted.submission?.nonce, 0);
          assert.equal(interrupted.submission?.hash !== undefined, testCase.point === "after-hash");
          assert.equal((await chain.receipts()).length, testCase.mined ? 1 : 0);

          await sync(dir, chain.context);

          const event = await first(dir);
          assert.equal(event.status, "CONFIRMED");
          assert.equal(event.confirmedBy, testCase.confirmedBy);
          assert.equal((await chain.receipts()).length, 1);
          assert.equal(event.transactionHash, (await chain.receipts())[0]!.transactionHash);
          assert.equal(await chain.nonceOf(), 1, "exactly one distributor transaction");
        });
      });
    }

    it("never re-sends while the submitted transaction is still pending", async () => {
      const chain = await setup();
      await chain.testClient.setAutomine(false);
      try {
        await withQueue([receiptEvent()], async (dir) => {
          await sync(dir, chain.context, { receiptTimeoutMs: 300 });

          const waiting = await first(dir);
          assert.equal(waiting.status, "SYNCING");
          assert.match(waiting.lastError!, /waiting for 0x/);
          const hash = waiting.submission!.hash as Hash;

          // Restart while it is still in the mempool.
          await sync(dir, chain.context, { receiptTimeoutMs: 300 });
          assert.match((await first(dir)).lastError!, /still pending; nothing re-sent/);
          assert.equal(await chain.nonceOf("pending"), 1, "one transaction in the mempool");

          await chain.testClient.mine({ blocks: 1 });
          await sync(dir, chain.context);

          const event = await first(dir);
          assert.equal(event.status, "CONFIRMED");
          assert.equal(event.confirmedBy, "SUBMISSION");
          assert.equal(event.transactionHash, hash);
          assert.equal((await chain.receipts()).length, 1);
        });
      } finally {
        await chain.testClient.setAutomine(true);
      }
    });

    it("re-sends a dropped transaction with the same nonce", async () => {
      const chain = await setup();
      await chain.testClient.setAutomine(false);
      await withQueue([receiptEvent()], async (dir) => {
        await sync(dir, chain.context, { receiptTimeoutMs: 300 });
        const dropped = (await first(dir)).submission!;
        await chain.testClient.dropTransaction({ hash: dropped.hash as Hash });
        await chain.testClient.setAutomine(true);

        await sync(dir, chain.context);

        const event = await first(dir);
        assert.equal(event.status, "CONFIRMED");
        assert.equal(event.confirmedBy, "SUBMISSION");
        // Same nonce and fields: the re-sent transaction replaces the
        // dropped one (here it is even byte-identical), never adds to it.
        const transaction = await chain.publicClient.getTransaction({ hash: event.transactionHash as Hash });
        assert.equal(transaction.nonce, dropped.nonce);
        assert.equal((await chain.receipts()).length, 1);
        assert.equal(await chain.nonceOf(), 1);
      });
    });

    it("keeps the submission when the RPC fails while waiting, then confirms it", async () => {
      const chain = await setup();
      await withQueue([receiptEvent()], async (dir) => {
        const context = { ...chain.context, publicClient: flaky(chain.context.publicClient, "waitForTransactionReceipt", 1) };
        await sync(dir, context);

        const waiting = await first(dir);
        assert.equal(waiting.status, "SYNCING");
        assert.equal(waiting.lastErrorKind, "TEMPORARY");
        assert.ok(waiting.submission?.hash);

        await sync(dir, chain.context);
        const event = await first(dir);
        assert.equal(event.status, "CONFIRMED");
        assert.equal(event.transactionHash, waiting.submission!.hash);
        assert.equal(await chain.nonceOf(), 1);
      });
    });

    it("does not send while a transaction from an earlier version (SYNCING, no submission record) is pending", async () => {
      const chain = await setup();
      await chain.testClient.setAutomine(false);
      try {
        await withQueue([receiptEvent("SN100005", { status: "SYNCING" })], async (dir) => {
          await chain.asDistributor.write.receiveMedicine([GTIN, "SN100005"]);

          await sync(dir, chain.context);
          assert.match((await first(dir)).lastError!, /still pending; nothing re-sent/);
          assert.equal(await chain.nonceOf("pending"), 1);

          await chain.testClient.mine({ blocks: 1 });
          await sync(dir, chain.context);
          const event = await first(dir);
          assert.equal(event.status, "CONFIRMED");
          assert.equal(event.confirmedBy, "RECONCILED");
          assert.equal(await chain.nonceOf(), 1);
        });
      } finally {
        await chain.testClient.setAutomine(true);
      }
    });
  });

  describe("temporary RPC failures", () => {
    it("retries reads within a run", async () => {
      const chain = await setup();
      await withQueue([receiptEvent()], async (dir) => {
        const context = { ...chain.context, publicClient: flaky(chain.context.publicClient, "readContract", 2) };
        await sync(dir, context);
        assert.equal((await first(dir)).status, "CONFIRMED");
      });
    });

    it("keeps the event queued when the RPC stays unavailable, without sending", async () => {
      const chain = await setup();
      await withQueue([receiptEvent()], async (dir) => {
        const context = { ...chain.context, publicClient: flaky(chain.context.publicClient, "readContract", 100) };
        const summary = await sync(dir, context);
        assert.equal(summary.pending, 1);

        const event = await first(dir);
        assert.equal(event.status, "PENDING_SYNC");
        assert.equal(event.lastErrorKind, "TEMPORARY");
        assert.match(event.lastError!, /HTTP request failed/);
        assert.equal(event.attempts, 1);
        assert.equal(await chain.nonceOf(), 0);

        await sync(dir, chain.context);
        const confirmed = await first(dir);
        assert.equal(confirmed.status, "CONFIRMED");
        assert.equal(confirmed.attempts, 2);
      });
    });
  });

  describe("failure classification", () => {
    it("keeps a receipt queued while the medicine is not yet registered or dispatched", async () => {
      const chain = await setup({ register: false });
      await withQueue([receiptEvent()], async (dir) => {
        await sync(dir, chain.context);
        assert.match((await first(dir)).lastError!, /not yet dispatched on-chain \(not registered\)/);

        await chain.asManufacturer.write.registerMedicine([GTIN, "SN100005", BATCH, EXPIRY]);
        await sync(dir, chain.context);
        const registered = await first(dir);
        assert.equal(registered.status, "PENDING_SYNC");
        assert.equal(registered.lastErrorKind, "TEMPORARY");
        assert.match(registered.lastError!, /\(Registered\)/);

        await chain.asManufacturer.write.dispatchMedicine([GTIN, "SN100005", localhost.actors.distributor]);
        await sync(dir, chain.context);
        assert.equal((await first(dir)).status, "CONFIRMED");
      });
    });

    it("rejects a receipt for a medicine dispatched to another distributor", async () => {
      const chain = await setup({ dispatch: false });
      await chain.asManufacturer.write.dispatchMedicine([GTIN, "SN100005", chain.otherDistributor.account.address]);
      await withQueue([receiptEvent()], async (dir) => {
        await sync(dir, chain.context);
        const event = await first(dir);
        assert.equal(event.status, "REJECTED");
        assert.equal(event.lastErrorKind, "PERMANENT");
        assert.match(event.lastError!, /not dispatched to this distributor/);
        assert.equal(await chain.nonceOf(), 0);
      });
    });

    it("rejects an expired medicine after simulation, without sending a transaction", async () => {
      const chain = await setup();
      const endOfDay = await chain.asAdmin.read.expiryToEndOfDayTimestamp([EXPIRY]);
      await chain.testClient.setNextBlockTimestamp({ timestamp: endOfDay + 1n });
      await chain.testClient.mine({ blocks: 1 });

      await withQueue([receiptEvent()], async (dir) => {
        await sync(dir, chain.context);
        const event = await first(dir);
        assert.equal(event.status, "REJECTED");
        assert.match(event.lastError!, /would revert: Medicine expired/);
        assert.equal(await chain.nonceOf(), 0);
      });
    });

    it("rejects events for another deployment or distributor", async () => {
      const chain = await setup();
      const events = [
        receiptEvent("SN-A", { chainId: 1 }),
        receiptEvent("SN-B", { contractAddress: "0x5FbDB2315678afecb367f032d93F642f64180aa3" }),
        receiptEvent("SN-C", { distributor: chain.otherDistributor.account.address }),
      ].map((event, index) => ({ ...event, eventId: `0x${String(index + 1).padStart(64, "0")}` }));

      await withQueue(events, async (dir) => {
        await sync(dir, chain.context);
        const results = await queued(dir);
        assert.deepEqual(results.map((event) => event.status), ["REJECTED", "REJECTED", "REJECTED"]);
        assert.match(results[0]!.lastError!, /chain 1/);
        assert.match(results[1]!.lastError!, /contract 0x5FbDB/);
        assert.match(results[2]!.lastError!, /distributor does not match/);
      });
    });

    it("keeps the receipt queued as ACTION_REQUIRED while the distributor is not authorized", async () => {
      const chain = await setup();
      await chain.asAdmin.write.revokeDistributor([localhost.actors.distributor]);
      await withQueue([receiptEvent()], async (dir) => {
        await sync(dir, chain.context);
        const blocked = await first(dir);
        assert.equal(blocked.status, "PENDING_SYNC");
        assert.equal(blocked.lastErrorKind, "ACTION_REQUIRED");
        assert.match(blocked.lastError!, /Distributor not authorized/);
        assert.equal(await chain.nonceOf(), 0);

        await chain.asAdmin.write.authorizeDistributor([localhost.actors.distributor]);
        await sync(dir, chain.context);
        assert.equal((await first(dir)).status, "CONFIRMED");
      });
    });

    it("classifies errors", () => {
      assert.equal(classifyError(new HttpRequestError({ url: "http://x", details: "fetch failed" })).kind, "TEMPORARY");
      assert.equal(classifyError(new Error("execution reverted: Medicine expired")).kind, "PERMANENT");
      assert.equal(classifyError(new Error("reverted with reason string 'Wrong distributor'")).kind, "PERMANENT");
      assert.equal(classifyError(new Error("Distributor not authorized")).kind, "ACTION_REQUIRED");
      assert.equal(classifyError(new Error("Medicine not dispatched")).kind, "TEMPORARY");
    });
  });

  describe("reconciliation with on-chain lifecycle events", () => {
    it("confirms a receipt made outside the sync from its MedicineReceived event", async () => {
      const chain = await setup();
      const hash = await chain.asDistributor.write.receiveMedicine([GTIN, "SN100005"]);

      await withQueue([receiptEvent()], async (dir) => {
        await sync(dir, chain.context);
        const event = await first(dir);
        assert.equal(event.status, "CONFIRMED");
        assert.equal(event.confirmedBy, "RECONCILED");
        assert.equal(event.transactionHash, hash);
        assert.equal(await chain.nonceOf(), 1, "no second transaction");
      });
    });

    it("reconciles a receipt recorded under a safety hold", async () => {
      const chain = await setup();
      await chain.asManufacturer.write.quarantineMedicine([GTIN, "SN100005", "Temperature excursion"]);

      await withQueue([receiptEvent()], async (dir) => {
        await sync(dir, chain.context);
        const event = await first(dir);
        assert.equal(event.status, "CONFIRMED");
        const [log] = await chain.receipts();
        assert.equal(log!.eventName, "MedicineReceivedUnderSafetyHold");
        assert.equal(event.transactionHash, log!.transactionHash);
      });
    });

    it("rejects a receipt when the medicine was received by another distributor", async () => {
      const chain = await setup({ dispatch: false });
      await chain.asManufacturer.write.dispatchMedicine([GTIN, "SN100005", chain.otherDistributor.account.address]);
      const asOther = await chain.viem.getContractAt(CONTRACT_NAME, localhost.contractAddress, { client: { wallet: chain.otherDistributor } });
      await asOther.write.receiveMedicine([GTIN, "SN100005"]);

      await withQueue([receiptEvent()], async (dir) => {
        await sync(dir, chain.context);
        const event = await first(dir);
        assert.equal(event.status, "REJECTED");
        assert.match(event.lastError!, /received by a different distributor/);
      });
    });

    it("waits for the required confirmations before confirming", async () => {
      const chain = await setup();
      await chain.asDistributor.write.receiveMedicine([GTIN, "SN100005"]);

      await withQueue([receiptEvent()], async (dir) => {
        await sync(dir, chain.context, { confirmations: 3 });
        const waiting = await first(dir);
        assert.equal(waiting.status, "PENDING_SYNC");
        assert.match(waiting.lastError!, /awaiting 3 confirmations/);

        await chain.testClient.mine({ blocks: 2 });
        await sync(dir, chain.context, { confirmations: 3 });
        assert.equal((await first(dir)).status, "CONFIRMED");
      });
    });
  });

  it("records the submission (from, nonce, hash) in the queue file while in flight", async () => {
    const chain = await setup();
    await withQueue([receiptEvent()], async (dir) => {
      await assert.rejects(sync(dir, chain.context, { faultAt: "after-hash" }), SimulatedSyncCrash);
      const { submission } = await first(dir);
      assert.equal(getAddress(submission!.from as Address), localhost.actors.distributor);
      assert.equal(submission!.nonce, 0);
      assert.match(submission!.hash!, /^0x[0-9a-f]{64}$/);
    });
  });
});
