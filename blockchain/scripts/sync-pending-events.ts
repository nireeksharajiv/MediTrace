
import path from "node:path";

import { connectMediTrace } from "./lib/connect.js";
import {
  defaultDataDirectory,
  EVENTS_FILE,
  withOfflineStore,
  type PendingEvent,
} from "./lib/offline-store.js";

const DATA_DIR = defaultDataDirectory();
const QUEUE_FILE = path.join(DATA_DIR, EVENTS_FILE);

const CONTRACT_NAME = "contracts/MediTrace.sol:MediTrace";

async function main() {
  console.log("\n===== MEDiTRACE OFFLINE EVENT SYNCHRONIZATION =====");

  // Connect to the local Hardhat network. Validates chain ID, contract
  // code and EIP-712 domain before any event is processed.
  const {
    viem,
    publicClient,
    contractAddress: CONTRACT_ADDRESS,
    wallet,
  } = await connectMediTrace();

  const distributor = wallet("distributor");

  console.log("Distributor:", distributor.account.address);
  console.log("Contract:", CONTRACT_ADDRESS);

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

    // Load pending events
    const events: PendingEvent[] = store.events;

    // Every status change is saved atomically before continuing.
    const saveEvents = (updated: PendingEvent[]) =>
      store.commit({ events: updated });

    const pendingEvents = events.filter(
      (event) =>
        event.status === "PENDING_SYNC" ||
        event.status === "SYNCING"
    );

    if (pendingEvents.length === 0) {
      console.log("\nNo pending events available for synchronization.");
      return;
    }

    console.log("\nPending events found:", pendingEvents.length);

    // Process each pending event
    for (const event of pendingEvents) {
      console.log("\n----------------------------------------");
      console.log("Medicine Serial:", event.serialNumber);
      console.log("Event ID:", event.eventId);

      try {
        // Validate blockchain network and contract
        const chainId = await publicClient.getChainId();

        if (Number(event.chainId) !== chainId) {
          throw new Error("Network chain ID mismatch.");
        }

        if (
          event.contractAddress.toLowerCase() !==
          CONTRACT_ADDRESS.toLowerCase()
        ) {
          throw new Error("Contract address mismatch.");
        }

        // Validate distributor
        if (
          event.distributor.toLowerCase() !==
          distributor.account.address.toLowerCase()
        ) {
          throw new Error("Distributor address mismatch.");
        }

        // Connect to MediTrace contract
        const contract = await viem.getContractAt(
          CONTRACT_NAME,
          event.contractAddress as `0x${string}`,
          {
            client: { wallet: distributor },
          }
        );

        console.log("Checking on-chain medicine status...");

        // Read medicine details from blockchain
        const medicine = await contract.read.getMedicine([
          event.gtin,
          event.serialNumber,
        ]);

        const currentStatus = Number(medicine.status);

        console.log("Current blockchain status:", currentStatus);

        // Status 3 = Received
        // The event may already have been confirmed on-chain.
        if (currentStatus === 3) {
          if (
            medicine.dispatchedTo.toLowerCase() !==
            distributor.account.address.toLowerCase()
          ) {
            event.status = "REJECTED";
            event.lastError =
              "Medicine was received by a different distributor.";

            await saveEvents(events);
            console.log("REJECTED: Different receiving distributor.");
            continue;
          }

          event.status = "CONFIRMED";
          event.confirmedAt = new Date().toISOString();
          delete event.lastError;

          await saveEvents(events);

          console.log("Already received on-chain.");
          console.log("Event marked as CONFIRMED.");
          continue;
        }

        // Status 2 = Dispatched
        if (currentStatus !== 2) {
          event.status = "REJECTED";
          event.lastError =
            `Invalid medicine status. Expected Dispatched (2), got ${currentStatus}.`;

          await saveEvents(events);

          console.log("REJECTED:", event.lastError);
          continue;
        }

        // Ensure medicine was dispatched to this distributor
        if (
          medicine.dispatchedTo.toLowerCase() !==
          distributor.account.address.toLowerCase()
        ) {
          event.status = "REJECTED";
          event.lastError =
            "Medicine was not dispatched to this distributor.";

          await saveEvents(events);

          console.log("REJECTED:", event.lastError);
          continue;
        }

        // Submit the receipt transaction
        console.log("Submitting receipt to blockchain...");

        event.status = "SYNCING";
        await saveEvents(events);

        const transactionHash =
          await contract.write.receiveMedicine([
            event.gtin,
            event.serialNumber,
          ]);

        console.log("Transaction submitted:", transactionHash);

        // Wait for blockchain confirmation
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: transactionHash,
        });

        if (receipt.status !== "success") {
          throw new Error("Blockchain transaction failed.");
        }

        // Verify the final state
        const updatedMedicine = await contract.read.getMedicine([
          event.gtin,
          event.serialNumber,
        ]);

        if (Number(updatedMedicine.status) !== 3) {
          throw new Error(
            "Transaction completed, but medicine status is not Received."
          );
        }

        if (
          updatedMedicine.dispatchedTo.toLowerCase() !==
          distributor.account.address.toLowerCase()
        ) {
          throw new Error(
            "Final distributor verification failed."
          );
        }

        // Update local event after successful confirmation
        event.status = "CONFIRMED";
        event.transactionHash = transactionHash;
        event.blockNumber = Number(receipt.blockNumber);
        event.confirmedAt = new Date().toISOString();

        delete event.lastError;

        await saveEvents(events);

        console.log("SUCCESS: Event synchronized!");
        console.log("Transaction:", transactionHash);
        console.log("Block Number:", receipt.blockNumber);
        console.log("Final Status: RECEIVED");
      } catch (error) {
        event.status = "PENDING_SYNC";

        event.lastError =
          error instanceof Error
            ? error.message
            : String(error);

        await saveEvents(events);

        console.error("Synchronization failed:", event.lastError);
        console.log("Event retained for retry.");
      }
    }

    // Final summary
    console.log("\n===== SYNCHRONIZATION SUMMARY =====");

    const confirmed = events.filter(
      (event) => event.status === "CONFIRMED"
    ).length;

    const pending = events.filter(
      (event) => event.status === "PENDING_SYNC" ||
        event.status === "SYNCING"
    ).length;

    const rejected = events.filter(
      (event) => event.status === "REJECTED"
    ).length;

    console.log("Confirmed:", confirmed);
    console.log("Pending:", pending);
    console.log("Rejected:", rejected);

    console.log("\nQueue file:", QUEUE_FILE);
    console.log("====================================");
  });
}

main().catch((error) => {
  console.error("\nSynchronization script failed:", error);
  process.exitCode = 1;
});
