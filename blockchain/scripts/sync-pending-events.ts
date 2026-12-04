
import path from "node:path";

import { createPublicClient, http } from "viem";

import { connectMediTrace } from "./lib/connect.js";
import {
  defaultDataDirectory,
  EVENTS_FILE,
  withOfflineStore,
} from "./lib/offline-store.js";
import {
  DEFAULT_MAX_RETRIES,
  getMediTraceAbi,
  syncPendingEvents,
  type ObserverClient,
} from "./lib/sync-engine.js";
import { formatError } from "./lib/sanitize-error.js";

const DATA_DIR = defaultDataDirectory();
const QUEUE_FILE = path.join(DATA_DIR, EVENTS_FILE);

/**
 * Run options. hardhat run passes no script arguments, so they are
 * environment variables:
 *   MEDITRACE_SYNC_MAX_RETRIES   retryable failures per event before it is
 *                                set to FAILED (default 20)
 *   MEDITRACE_SYNC_RETRY_FAILED  "1" puts FAILED events back in the queue
 *   MEDITRACE_SYNC_OBSERVER_RPC_URLS
 *                                comma-separated RPC URLs of other nodes of
 *                                the same chain. All must answer before their
 *                                common silence allows a same-nonce
 *                                replacement. They may contain API keys, so
 *                                they are never printed.
 */
function maxRetriesSetting(): number {
  const raw = process.env.MEDITRACE_SYNC_MAX_RETRIES;
  if (raw === undefined || raw === "") {
    return DEFAULT_MAX_RETRIES;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("MEDITRACE_SYNC_MAX_RETRIES must be a positive integer.");
  }
  return value;
}

const RETRY_FAILED = process.env.MEDITRACE_SYNC_RETRY_FAILED === "1";

/** Observer nodes, each checked to serve the configured chain. */
async function observerClients(chainId: number): Promise<ObserverClient[]> {
  const urls = (process.env.MEDITRACE_SYNC_OBSERVER_RPC_URLS ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter((url) => url !== "");

  const observers: ObserverClient[] = [];
  for (const [index, url] of urls.entries()) {
    const client = createPublicClient({ transport: http(url, { retryCount: 0, timeout: 10_000 }) });
    const actual = await client.getChainId();
    if (actual !== chainId) {
      throw new Error(`Observer RPC ${index + 1} serves chain ${actual}, not ${chainId}.`);
    }
    observers.push(client);
  }
  return observers;
}

async function main() {
  console.log("\n===== MEDiTRACE OFFLINE EVENT SYNCHRONIZATION =====");

  const maxRetries = maxRetriesSetting();

  // Connect to the local Hardhat network. Validates chain ID, contract
  // code and EIP-712 domain before any event is processed.
  const {
    viem,
    publicClient,
    profile,
    contractAddress: CONTRACT_ADDRESS,
    wallet,
  } = await connectMediTrace();

  const distributor = wallet("distributor");

  console.log("Distributor:", distributor.account.address);
  console.log("Contract:", CONTRACT_ADDRESS);

  const abi = await getMediTraceAbi(viem, CONTRACT_ADDRESS);
  const observers = await observerClients(profile.chainId);
  if (observers.length > 0) {
    console.log("Observer RPC nodes:", observers.length);
  }

  // The queue stays locked for the whole run, so a receipt recorded
  // meanwhile cannot be overwritten by this script's saves. Any
  // interrupted earlier commit is completed first.
  await withOfflineStore(DATA_DIR, async (store) => {
    if (!store.exists.events) {
      throw new Error(
        "Pending events file not found. Run verify-offline-packet.ts first."
      );
    }

    if (store.recovered) {
      console.log("Completed an interrupted earlier commit.");
    }

    const queued = store.events.filter(
      (event) =>
        event.status === "PENDING_SYNC" ||
        event.status === "SYNCING" ||
        (RETRY_FAILED && event.status === "FAILED")
    ).length;

    if (queued === 0) {
      console.log("\nNo pending events available for synchronization.");
      return;
    }

    console.log("\nPending events found:", queued);

    // Every status change, and every transaction nonce and hash, is saved
    // atomically before the next step (see lib/sync-engine.ts).
    const summary = await syncPendingEvents(
      store,
      {
        publicClient,
        distributor,
        profile,
        abi,
        observers,
      },
      { maxRetries, retryFailed: RETRY_FAILED }
    );

    console.log("\n===== SYNCHRONIZATION SUMMARY =====");
    console.log("Confirmed:", summary.confirmed);
    console.log("Pending:", summary.pending);
    console.log("Rejected:", summary.rejected);
    console.log("Failed (retry limit reached):", summary.failed);
    if (summary.requeued > 0) {
      console.log("Requeued:", summary.requeued);
    }

    if (summary.pending > 0) {
      console.log(
        "Pending events are kept with their last error; run this script again to retry."
      );
    }

    if (summary.failed > 0) {
      console.log(
        "FAILED events reached the retry limit. Check lastError in the queue file, then run again with MEDITRACE_SYNC_RETRY_FAILED=1 to requeue them."
      );
    }

    console.log("\nQueue file:", QUEUE_FILE);
    console.log("====================================");
  });
}

main().catch((error) => {
  console.error("\nSynchronization script failed:", formatError(error));
  process.exitCode = 1;
});
