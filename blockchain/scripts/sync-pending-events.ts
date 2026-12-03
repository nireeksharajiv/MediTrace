
import path from "node:path";

import { connectMediTrace } from "./lib/connect.js";
import {
  defaultDataDirectory,
  EVENTS_FILE,
  withOfflineStore,
} from "./lib/offline-store.js";
import {
  getMediTraceAbi,
  syncPendingEvents,
} from "./lib/sync-engine.js";

const DATA_DIR = defaultDataDirectory();
const QUEUE_FILE = path.join(DATA_DIR, EVENTS_FILE);

async function main() {
  console.log("\n===== MEDiTRACE OFFLINE EVENT SYNCHRONIZATION =====");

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
      (event) => event.status === "PENDING_SYNC" || event.status === "SYNCING"
    ).length;

    if (queued === 0) {
      console.log("\nNo pending events available for synchronization.");
      return;
    }

    console.log("\nPending events found:", queued);

    // Every status change, and every transaction nonce and hash, is saved
    // atomically before the next step (see lib/sync-engine.ts).
    const summary = await syncPendingEvents(store, {
      publicClient,
      distributor,
      profile,
      abi,
    });

    console.log("\n===== SYNCHRONIZATION SUMMARY =====");
    console.log("Confirmed:", summary.confirmed);
    console.log("Pending:", summary.pending);
    console.log("Rejected:", summary.rejected);

    if (summary.pending > 0) {
      console.log(
        "Pending events are kept with their last error; run this script again to retry."
      );
    }

    console.log("\nQueue file:", QUEUE_FILE);
    console.log("====================================");
  });
}

main().catch((error) => {
  console.error("\nSynchronization script failed:", error);
  process.exitCode = 1;
});
