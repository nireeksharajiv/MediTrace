import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";

import { network } from "hardhat";
import {
  getAddress,
  HttpRequestError,
  pad,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Address,
  type Hash,
  type TransactionReceipt,
} from "viem";

import { loadProfile } from "../scripts/lib/config.js";
import { resolveActor } from "../scripts/lib/deployment.js";
import { deployAtConfiguredAddress } from "../scripts/lib/local-deployment.js";
import {
  buildReceiptEvent,
  EVENTS_FILE,
  parsePendingEvents,
  withOfflineStore,
  type PendingEvent,
} from "../scripts/lib/offline-store.js";
import { formatError } from "../scripts/lib/sanitize-error.js";
import {
  classifyError,
  CONTRACT_NAME,
  SimulatedSyncCrash,
  syncPendingEvents,
  syncState,
  type SyncContext,
  type SyncEvent,
  type SyncFaultPoint,
  type SyncOptions,
  type RetryInfo,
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
  return failing(client, method, failures, () => new HttpRequestError({ url: "http://127.0.0.1:8545", details: "fetch failed" }));
}

/** A public client whose given method throws makeError() for the first failures calls. */
function failing(client: SyncPublicClient, method: string, failures: number, makeError: () => Error): SyncPublicClient {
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
          throw makeError();
        }
        return value.apply(target, args);
      };
    },
  });
}

type Method = (...args: unknown[]) => Promise<unknown>;

/** A public client with some methods replaced; each override gets the original. */
function withOverrides(
  client: SyncPublicClient,
  overrides: Record<string, (original: Method, ...args: unknown[]) => Promise<unknown>>
): SyncPublicClient {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      const override = typeof property === "string" ? overrides[property] : undefined;
      if (!override || typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]) => override((...inner: unknown[]) => value.apply(target, inner), ...args);
    },
  });
}

/** A node that returns altered transaction receipts. */
const tamperReceipt = (client: SyncPublicClient, change: (receipt: TransactionReceipt) => TransactionReceipt) =>
  withOverrides(client, {
    getTransactionReceipt: async (original, args) => change((await original(args)) as TransactionReceipt),
  });

/** A node whose mempool view lacks every transaction: NOT_FOUND, pending count = latest. */
const blind = (client: SyncPublicClient) =>
  withOverrides(client, {
    getTransaction: async (_original, args) => {
      throw new TransactionNotFoundError({ hash: (args as { hash: Hash }).hash });
    },
    getTransactionReceipt: async (original, args) => {
      const receipt = await original(args).catch(() => undefined);
      if (receipt === undefined) {
        throw new TransactionReceiptNotFoundError({ hash: (args as { hash: Hash }).hash });
      }
      return receipt;
    },
    getTransactionCount: (original, args) =>
      original({ ...(args as { address: Address }), blockTag: "latest" }),
  });

/** A node that cannot be reached for transaction lookups. */
const unreachable = (client: SyncPublicClient) => {
  const down = async () => {
    throw new HttpRequestError({ url: "http://127.0.0.1:9", details: "fetch failed" });
  };
  return withOverrides(client, { getTransaction: down, getTransactionReceipt: down, getTransactionCount: down });
};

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

        // Within the grace period an unknown transaction is not replaced.
        await sync(dir, chain.context);
        const held = await first(dir);
        assert.equal(held.status, "SYNCING");
        assert.ok(held.submission?.missingSince);
        assert.match(held.lastError!, /unknown to every configured RPC node.*same-nonce replacement.*nothing re-sent/);
        assert.equal(await chain.nonceOf(), 0);

        await sync(dir, chain.context, { dropGraceMs: 0 });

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

  describe("bounded retries and failure states", () => {
    it("sets an event to FAILED once the retry limit is reached, then requeues it on request", async () => {
      const chain = await setup();
      await withQueue([receiptEvent()], async (dir) => {
        const down = { ...chain.context, publicClient: flaky(chain.context.publicClient, "readContract", 1000) };

        await sync(dir, down, { maxRetries: 2 });
        const once = await first(dir);
        assert.equal(once.status, "PENDING_SYNC");
        assert.equal(once.retries, 1);
        assert.equal(syncState(once), "RETRYABLE_FAILURE");

        const summary = await sync(dir, down, { maxRetries: 2 });
        const failed = await first(dir);
        assert.equal(summary.failed, 1);
        assert.equal(summary.outcomes[failed.eventId], "FAILED");
        assert.equal(failed.status, "FAILED");
        assert.equal(failed.retries, 2);
        assert.equal(failed.lastErrorKind, "TEMPORARY");
        assert.ok(failed.failedAt);
        assert.equal(syncState(failed), "PERMANENT_FAILURE");

        // A FAILED event is not processed again by itself.
        assert.equal((await sync(dir, chain.context, { maxRetries: 2 })).processed, 0);
        assert.equal(await chain.nonceOf(), 0);

        const requeued = await sync(dir, chain.context, { maxRetries: 2, retryFailed: true });
        assert.equal(requeued.requeued, 1);
        const event = await first(dir);
        assert.equal(event.status, "CONFIRMED");
        assert.equal(event.failedAt, undefined);
        assert.ok(event.requeuedAt);
        assert.equal(syncState(event), "CONFIRMED");
        assert.equal(await chain.nonceOf(), 1);
      });
    });

    it("treats a permanent RPC failure as action required: not retried in the run, bounded, never rejected", async () => {
      const chain = await setup();
      await withQueue([receiptEvent()], async (dir) => {
        let calls = 0;
        const unauthorized = {
          ...chain.context,
          publicClient: failing(chain.context.publicClient, "readContract", 1000, () => {
            calls += 1;
            return new HttpRequestError({ url: "https://rpc.example.io/v3/0123456789abcdef", status: 401, details: "invalid project id" });
          }),
        };

        await sync(dir, unauthorized, { maxRetries: 2, readAttempts: 3 });
        const blocked = await first(dir);
        assert.equal(calls, 1, "an authentication failure is not retried within the run");
        assert.equal(blocked.status, "PENDING_SYNC");
        assert.equal(blocked.lastErrorKind, "ACTION_REQUIRED");
        assert.ok(!blocked.lastError!.includes("0123456789abcdef"));

        await sync(dir, unauthorized, { maxRetries: 2 });
        const failed = await first(dir);
        assert.equal(failed.status, "FAILED");
        assert.equal(failed.lastErrorKind, "ACTION_REQUIRED");
        assert.equal(await chain.nonceOf(), 0);
      });
    });

    it("never sets an event with a transaction in flight to FAILED", async () => {
      const chain = await setup();
      await chain.testClient.setAutomine(false);
      try {
        await withQueue([receiptEvent()], async (dir) => {
          for (let run = 0; run < 3; run += 1) {
            await sync(dir, chain.context, { maxRetries: 1, receiptTimeoutMs: 200 });
          }
          const waiting = await first(dir);
          assert.equal(waiting.status, "SYNCING");
          assert.ok(waiting.submission?.hash);
          assert.equal(waiting.retries, undefined);
          assert.equal(await chain.nonceOf("pending"), 1, "one transaction in the mempool");

          await chain.testClient.mine({ blocks: 1 });
          await sync(dir, chain.context, { maxRetries: 1 });
          assert.equal((await first(dir)).status, "CONFIRMED");
        });
      } finally {
        await chain.testClient.setAutomine(true);
      }
    });

    it("reads queue files written before these fields existed, and refuses a FAILED event with a submission", async () => {
      const chain = await setup();
      const legacy = receiptEvent();
      assert.equal((legacy as SyncEvent).retries, undefined);
      await withQueue([legacy], async (dir) => {
        await sync(dir, chain.context);
        assert.equal((await first(dir)).status, "CONFIRMED");
      });

      const invalid = {
        ...receiptEvent(),
        status: "FAILED",
        submission: { from: localhost.actors.distributor, nonce: 0, preparedAt: new Date().toISOString() },
      };
      assert.throws(
        () => parsePendingEvents("pending-events.json", JSON.stringify([invalid])),
        /has a submission but status FAILED/
      );
      assert.throws(
        () => parsePendingEvents("pending-events.json", JSON.stringify([{ ...receiptEvent(), retries: -1 }])),
        /retries must be a non-negative integer/
      );
    });

    it("rejects an invalid retry limit", async () => {
      const chain = await setup();
      await withQueue([receiptEvent()], async (dir) => {
        await assert.rejects(sync(dir, chain.context, { maxRetries: 0 }), RangeError);
      });
    });
  });

  describe("receipt verification before confirmation", () => {
    /** Confirms, after a rejected attempt, that the real data still confirms the event. */
    async function confirmsWithRealNode(dir: string, chain: Awaited<ReturnType<typeof setup>>, hash: Hash) {
      await sync(dir, chain.context);
      const event = await first(dir);
      assert.equal(event.status, "CONFIRMED");
      assert.equal(event.transactionHash, hash);
      assert.equal(await chain.nonceOf(), 1, "never re-sent");
    }

    it("waits while the transaction receipt is not yet available", async () => {
      const chain = await setup();
      const hash = await chain.asDistributor.write.receiveMedicine([GTIN, "SN100005"]);
      await withQueue([receiptEvent()], async (dir) => {
        const noReceipt = {
          ...chain.context,
          publicClient: withOverrides(chain.context.publicClient, {
            getTransactionReceipt: async (_original, args) => {
              throw new TransactionReceiptNotFoundError({ hash: (args as { hash: Hash }).hash });
            },
          }),
        };
        await sync(dir, noReceipt);
        const waiting = await first(dir);
        assert.equal(waiting.status, "PENDING_SYNC");
        assert.equal(waiting.lastErrorKind, "TEMPORARY");
        assert.match(waiting.lastError!, /receipt of 0x[0-9a-f]+ is not available yet/);

        await confirmsWithRealNode(dir, chain, hash);
      });
    });

    it("does not confirm when the receipt of the submitted transaction reports failure", async () => {
      const chain = await setup();
      await withQueue([receiptEvent()], async (dir) => {
        await assert.rejects(sync(dir, chain.context, { faultAt: "after-hash" }), SimulatedSyncCrash);
        const hash = (await first(dir)).submission!.hash as Hash;

        await sync(dir, { ...chain.context, publicClient: tamperReceipt(chain.context.publicClient, (receipt) => ({ ...receipt, status: "reverted" })) });
        const blocked = await first(dir);
        assert.notEqual(blocked.status, "CONFIRMED");
        assert.equal(blocked.lastErrorKind, "ACTION_REQUIRED");
        assert.match(blocked.lastError!, /reverted/);

        await confirmsWithRealNode(dir, chain, hash);
      });
    });

    it("does not confirm when the receipt lacks the expected lifecycle event", async () => {
      const chain = await setup();
      const hash = await chain.asDistributor.write.receiveMedicine([GTIN, "SN100005"]);
      await withQueue([receiptEvent()], async (dir) => {
        await sync(dir, { ...chain.context, publicClient: tamperReceipt(chain.context.publicClient, (receipt) => ({ ...receipt, logs: [] })) });
        const blocked = await first(dir);
        assert.equal(blocked.status, "PENDING_SYNC");
        assert.equal(blocked.lastErrorKind, "ACTION_REQUIRED");
        assert.match(blocked.lastError!, /did not emit the receipt event/);

        await confirmsWithRealNode(dir, chain, hash);
      });
    });

    it("does not confirm a receipt event with other arguments, in the receipt or in the event query", async () => {
      const chain = await setup();
      const hash = await chain.asDistributor.write.receiveMedicine([GTIN, "SN100005"]);
      const other = chain.otherDistributor.account.address;

      await withQueue([receiptEvent()], async (dir) => {
        // The receipt log names another distributor.
        const wrongTopic = tamperReceipt(chain.context.publicClient, (receipt) => ({
          ...receipt,
          logs: receipt.logs.map((entry) => ({
            ...entry,
            topics: [entry.topics[0]!, entry.topics[1]!, pad(other)] as typeof entry.topics,
          })),
        }));
        await sync(dir, { ...chain.context, publicClient: wrongTopic });
        assert.match((await first(dir)).lastError!, /did not emit the receipt event for this medicine and distributor/);

        // The node's event query returns a log for another medicine.
        const wrongArgs = withOverrides(chain.context.publicClient, {
          getContractEvents: async (original, args) => {
            const logs = (await original(args)) as Array<{ args: Record<string, unknown> }>;
            return logs.map((entry) => ({ ...entry, args: { ...entry.args, medicineId: `0x${"11".repeat(32)}` } }));
          },
        });
        await sync(dir, { ...chain.context, publicClient: wrongArgs });
        const blocked = await first(dir);
        assert.equal(blocked.status, "PENDING_SYNC");
        assert.equal(blocked.lastErrorKind, "ACTION_REQUIRED");
        assert.match(blocked.lastError!, /do not match this medicine, distributor and contract/);

        await confirmsWithRealNode(dir, chain, hash);
      });
    });

    it("does not confirm a receipt of a call to another contract", async () => {
      const chain = await setup();
      const hash = await chain.asDistributor.write.receiveMedicine([GTIN, "SN100005"]);
      await withQueue([receiptEvent()], async (dir) => {
        const elsewhere = tamperReceipt(chain.context.publicClient, (receipt) => ({
          ...receipt,
          to: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
        }));
        await sync(dir, { ...chain.context, publicClient: elsewhere });
        assert.match((await first(dir)).lastError!, /was not a call to the MediTrace contract/);

        await confirmsWithRealNode(dir, chain, hash);
      });
    });
  });

  describe("recovery across RPC nodes", () => {
    it("finds a pending transaction on another RPC node and never re-sends it", async () => {
      const chain = await setup();
      await chain.testClient.setAutomine(false);
      try {
        await withQueue([receiptEvent()], async (dir) => {
          await sync(dir, chain.context, { receiptTimeoutMs: 300 });
          const hash = (await first(dir)).submission!.hash as Hash;

          // The primary node no longer sees it, one observer is down, the
          // other still has it in its mempool. No grace period applies.
          const context: SyncContext = {
            ...chain.context,
            publicClient: blind(chain.context.publicClient),
            observers: [unreachable(chain.context.publicClient), chain.context.publicClient],
          };
          const logs: string[] = [];
          await sync(dir, context, { dropGraceMs: 0, log: (line) => logs.push(line) });

          const held = await first(dir);
          assert.equal(held.status, "SYNCING");
          assert.equal(held.submission!.hash, hash);
          assert.equal(held.submission!.missingSince, undefined);
          assert.match(held.lastError!, /still pending; nothing re-sent/);
          assert.ok(logs.some((line) => /observer RPC 1 unavailable/.test(line)));
          assert.equal(await chain.nonceOf("pending"), 1);

          await chain.testClient.mine({ blocks: 1 });
          await sync(dir, chain.context);
          const event = await first(dir);
          assert.equal(event.status, "CONFIRMED");
          assert.equal(event.confirmedBy, "SUBMISSION");
          assert.equal(event.transactionHash, hash);
          assert.equal(await chain.nonceOf(), 1);
        });
      } finally {
        await chain.testClient.setAutomine(true);
      }
    });

    it("does not treat NOT_FOUND from a single node as a dropped transaction", async () => {
      const chain = await setup();
      await chain.testClient.setAutomine(false);
      try {
        await withQueue([receiptEvent()], async (dir) => {
          await sync(dir, chain.context, { receiptTimeoutMs: 300 });
          const hash = (await first(dir)).submission!.hash as Hash;

          for (let run = 0; run < 2; run += 1) {
            await sync(dir, { ...chain.context, publicClient: blind(chain.context.publicClient) });
          }
          const held = await first(dir);
          assert.equal(held.status, "SYNCING");
          assert.ok(held.submission!.missingSince);
          assert.match(held.lastError!, /unknown to every configured RPC node/);
          assert.equal(await chain.nonceOf("pending"), 1, "nothing re-sent");

          await chain.testClient.mine({ blocks: 1 });
          await sync(dir, chain.context);
          const event = await first(dir);
          assert.equal(event.status, "CONFIRMED");
          assert.equal(event.transactionHash, hash);
          assert.equal(event.submission, undefined);
        });
      } finally {
        await chain.testClient.setAutomine(true);
      }
    });
  });

  describe("duplicates, batches and restarts", () => {
    it("confirms duplicate receipts of one medicine against a single transaction", async () => {
      const chain = await setup();
      const duplicate = { ...receiptEvent(), eventId: `0x${"d".repeat(64)}`, nonce: "9002" };
      await withQueue([receiptEvent(), duplicate], async (dir) => {
        await sync(dir, chain.context);
        const [original, copy] = await queued(dir);
        assert.equal(original!.status, "CONFIRMED");
        assert.equal(copy!.status, "CONFIRMED");
        assert.equal(original!.confirmedBy, "SUBMISSION");
        assert.equal(copy!.confirmedBy, "RECONCILED");
        assert.equal(copy!.transactionHash, original!.transactionHash);
        assert.equal((await chain.receipts()).length, 1);
        assert.equal(await chain.nonceOf(), 1);
      });
    });

    it("serializes concurrent synchronization runs so a receipt is sent once", async () => {
      const chain = await setup();
      await withQueue([receiptEvent()], async (dir) => {
        const results = await Promise.allSettled([sync(dir, chain.context), sync(dir, chain.context)]);
        assert.ok(results.every((result) => result.status === "fulfilled"));
        assert.equal((await first(dir)).status, "CONFIRMED");
        assert.equal((await chain.receipts()).length, 1);
        assert.equal(await chain.nonceOf(), 1);
      });
    });

    it("recovers a batch of pending events after the process stops mid-run", async () => {
      const chain = await setup();
      for (const serial of ["SN-B", "SN-C"]) {
        await chain.asManufacturer.write.registerMedicine([GTIN, serial, BATCH, EXPIRY]);
      }
      await chain.asManufacturer.write.dispatchMedicine([GTIN, "SN-B", localhost.actors.distributor]);
      // SN-C is registered but not dispatched yet.

      const events = ["SN100005", "SN-B", "SN-C"].map((serial, index) => ({
        ...receiptEvent(serial),
        eventId: `0x${String(index + 1).padStart(64, "0")}`,
      }));

      await withQueue(events, async (dir) => {
        await assert.rejects(sync(dir, chain.context, { faultAt: "after-hash" }), SimulatedSyncCrash);
        const [interrupted, untouched] = await queued(dir);
        assert.equal(interrupted!.status, "SYNCING");
        assert.ok(interrupted!.submission?.hash);
        assert.equal(untouched!.status, "PENDING_SYNC");

        const summary = await sync(dir, chain.context);
        assert.equal(summary.confirmed, 2);
        assert.equal(summary.pending, 1);

        const [a, b, c] = await queued(dir);
        assert.equal(a!.status, "CONFIRMED");
        assert.equal(a!.transactionHash, interrupted!.submission!.hash);
        assert.equal(b!.status, "CONFIRMED");
        assert.equal(c!.status, "PENDING_SYNC");
        assert.match(c!.lastError!, /not yet dispatched/);
        assert.equal(await chain.nonceOf(), 2, "one transaction per dispatched medicine");
      });
    });
  });

  describe("sanitized errors in logs, callbacks and the queue", () => {
    const KEY = "f00dbabe1234567890abcdef0badc0de";
    const leaky = () =>
      new HttpRequestError({
        url: `https://user:pass@rpc.example.io/v3/${KEY}?apikey=${KEY}`,
        body: { method: "eth_call", password: "s3cret-pass" },
        details: `rejected ${KEY}`,
        cause: new Error(`Authorization: Bearer ${KEY}.tok.en`),
      });
    const clean = (text: string) => !text.includes(KEY) && !text.includes("s3cret-pass") && !text.includes("user:pass");

    it("passes only sanitized errors to the retry callback and the log", async () => {
      const chain = await setup();
      await withQueue([receiptEvent()], async (dir) => {
        const retries: RetryInfo[] = [];
        const logs: string[] = [];
        const context = { ...chain.context, publicClient: failing(chain.context.publicClient, "readContract", 2, leaky) };
        await sync(dir, context, { readAttempts: 3, onRetry: (info) => retries.push(info), log: (line) => logs.push(line) });

        assert.equal(retries.length, 2);
        assert.equal(retries[0]!.operation, "getMedicine");
        assert.equal(retries[0]!.kind, "TEMPORARY");
        for (const info of retries) {
          assert.ok(clean(inspect(info, { depth: 10, showHidden: true })), inspect(info, { depth: 10 }));
          assert.ok(info.error.cause instanceof Error, "nested cause kept, sanitized");
          assert.ok(clean(formatError(info.error)));
        }
        assert.ok(logs.every(clean), logs.join("\n"));
        assert.equal((await first(dir)).status, "CONFIRMED");
      });
    });

    it("stores and logs only sanitized messages when the RPC keeps failing", async () => {
      const chain = await setup();
      await withQueue([receiptEvent()], async (dir) => {
        const logs: string[] = [];
        const context = { ...chain.context, publicClient: failing(chain.context.publicClient, "readContract", 1000, leaky) };
        await sync(dir, context, { log: (line) => logs.push(line) });
        assert.ok(clean(await readFile(join(dir, EVENTS_FILE), "utf8")));
        assert.ok(logs.every(clean), logs.join("\n"));
      });
    });
  });

  describe("evidence required before a submission is replaced", () => {
    it("does not conclude a transaction was dropped while an observer is unreachable, then replaces it with the same nonce", async () => {
      const chain = await setup();
      await chain.testClient.setAutomine(false);
      try {
        await withQueue([receiptEvent()], async (dir) => {
          await sync(dir, chain.context, { receiptTimeoutMs: 300 });
          const original = (await first(dir)).submission!;
          await chain.testClient.dropTransaction({ hash: original.hash as Hash });

          // Every reachable node says "unknown, nonce free", but an observer is down.
          await sync(dir, { ...chain.context, observers: [unreachable(chain.context.publicClient)] }, { dropGraceMs: 0 });
          const held = await first(dir);
          assert.equal(held.status, "SYNCING");
          assert.equal(held.submission!.hash, original.hash);
          assert.equal(held.submission!.missingSince, undefined, "absence of evidence starts no grace period");
          assert.match(held.lastError!, /not every configured RPC node answered; nothing is concluded.*nothing re-sent/);
          assert.equal(held.retries, undefined);
          assert.equal(await chain.nonceOf("pending"), 0, "nothing sent");

          // All nodes answer and agree: replaced, with the same nonce.
          await sync(dir, chain.context, { dropGraceMs: 0, receiptTimeoutMs: 300 });
          const replaced = (await first(dir)).submission!;
          // Same sender and nonce (here even byte-identical to the dropped one).
          assert.equal(replaced.from, original.from);
          assert.equal(replaced.nonce, original.nonce);
          assert.ok(replaced.hash);
          assert.deepEqual(replaced.replacedHashes, [original.hash]);

          await chain.testClient.mine({ blocks: 1 });
          await sync(dir, chain.context);
          const event = await first(dir);
          assert.equal(event.status, "CONFIRMED");
          assert.equal(event.confirmedBy, "SUBMISSION");
          assert.equal(event.transactionHash, replaced.hash);
          assert.equal((await chain.receipts()).length, 1);
          assert.equal(await chain.nonceOf(), 1);
        });
      } finally {
        await chain.testClient.setAutomine(true);
      }
    });

    it("never replaces a submission with a different nonce, and stops at the retry limit", async () => {
      const chain = await setup();
      const uncertain: SyncEvent = {
        ...receiptEvent(),
        status: "SYNCING",
        submission: { from: localhost.actors.distributor, nonce: 5, preparedAt: new Date().toISOString() },
      };
      await withQueue([uncertain], async (dir) => {
        await sync(dir, chain.context, { maxRetries: 2 });
        const held = await first(dir);
        assert.equal(held.status, "SYNCING");
        assert.equal(held.submission!.nonce, 5, "the record is kept");
        assert.equal(held.lastErrorKind, "ACTION_REQUIRED");
        assert.match(held.lastError!, /used nonce 5 .* next nonce .* is 0; nothing re-sent/);
        assert.equal(held.retries, 1);
        assert.equal(await chain.nonceOf("pending"), 0);

        await sync(dir, chain.context, { maxRetries: 2 });
        const failed = await first(dir);
        assert.equal(failed.status, "FAILED");
        assert.equal(failed.submission, undefined);
        assert.equal(failed.lastSubmission!.nonce, 5);
        assert.equal(failed.retries, 2);
        assert.equal(await chain.nonceOf("pending"), 0, "nothing sent");
      });
    });

    it("reconciles an uncertain broadcast that did reach the chain instead of re-sending it", async () => {
      const chain = await setup();
      const lostAnswer = new Proxy(chain.distributor, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (property !== "writeContract" || typeof value !== "function") {
            return value;
          }
          return async (...args: unknown[]) => {
            await value.apply(target, args);
            throw new HttpRequestError({ url: "http://127.0.0.1:8545", details: "socket hang up" });
          };
        },
      });

      await withQueue([receiptEvent()], async (dir) => {
        await sync(dir, { ...chain.context, distributor: lostAnswer });
        const uncertain = await first(dir);
        assert.equal(uncertain.status, "SYNCING");
        assert.equal(uncertain.submission!.hash, undefined);
        assert.match(uncertain.lastError!, /submission failed/);

        await sync(dir, chain.context, { dropGraceMs: 0 });
        const event = await first(dir);
        assert.equal(event.status, "CONFIRMED");
        assert.equal(event.confirmedBy, "RECONCILED");
        assert.equal((await chain.receipts()).length, 1);
        assert.equal(await chain.nonceOf(), 1, "never re-sent");
      });
    });

    it("refuses a malformed replacement history", () => {
      const event = {
        ...receiptEvent(),
        status: "SYNCING",
        submission: { from: localhost.actors.distributor, nonce: 0, preparedAt: new Date().toISOString(), replacedHashes: ["0x1234"] },
      };
      assert.throws(
        () => parsePendingEvents("pending-events.json", JSON.stringify([event])),
        /replacedHashes must be 32-byte hex strings/
      );
    });
  });
});
