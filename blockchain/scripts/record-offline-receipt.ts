
import {
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from "viem";

import { readFile } from "node:fs/promises";

import { join } from "node:path";

import {
  assertTrustedDomain,
  TRANSFER_AUTHORIZATION_TYPES,
} from "./lib/trusted-domain.js";
import { loadProfile, OFFLINE_PROFILE } from "./lib/config.js";
import {
  buildReceiptEvent,
  defaultDataDirectory,
  EVENTS_FILE,
  isSameReceipt,
  nonceKey,
  withOfflineStore,
  type PendingEvent,
} from "./lib/offline-store.js";
import { sanitizedMessage } from "./lib/sanitize-error.js";

/**
 * Ensures the receipt for an authorization accepted by
 * verify-offline-packet.ts is in the pending synchronization queue.
 *
 * verify-offline-packet.ts now queues the receipt in the same atomic step
 * that stores the nonce, so normally this only confirms it. It still
 * creates the receipt for a nonce accepted without one (data written by
 * an earlier version), so such a receipt is never lost. Running it again
 * never creates a second receipt.
 */

async function main() {
  console.log("\n===== MEDiTRACE OFFLINE RECEIPT QUEUE =====");

  // =====================================
  // 1. LOAD AUTHORIZATION PACKET
  // =====================================

  const packetPath = join(
    process.cwd(),
    "packets",
    "authorization-SN100005.json"
  );

  const packet = JSON.parse(
    await readFile(packetPath, "utf8")
  );

  if (
    packet.packetVersion !== "1.0" ||
    packet.protocol !== "MediTrace-EIP712"
  ) {
    throw new Error("Invalid authorization packet");
  }

  // The packet's domain must match the trusted deployment. The trusted
  // domain is used for signature recovery and is the source of the
  // chainId and contractAddress written to the pending event.
  const domain = assertTrustedDomain(packet.domain);

  const authorization = {
    gtin: String(packet.authorization.gtin),
    serialNumber: String(packet.authorization.serialNumber),
    batchNumber: String(packet.authorization.batchNumber),
    manufacturer: packet.authorization.manufacturer as Address,
    distributor: packet.authorization.distributor as Address,
    nonce: BigInt(packet.authorization.nonce),
    expiresAt: BigInt(packet.authorization.expiresAt),
  };

  const signature = packet.signature as Hex;

  // =====================================
  // 2. VERIFY TRUSTED PARTICIPANTS
  // =====================================

  console.log("\n1. VERIFYING AUTHORIZATION");

  // Trusted manufacturers and local distributor identity, from the
  // trusted network configuration.
  const { actors } = loadProfile(OFFLINE_PROFILE);

  const trustedManufacturers: readonly Address[] = actors.manufacturers;

  const localDistributor: Address = actors.distributor;

  if (
    !trustedManufacturers.some(
      (address) =>
        address.toLowerCase() ===
        authorization.manufacturer.toLowerCase()
    )
  ) {
    throw new Error("Untrusted manufacturer");
  }

  if (
    authorization.distributor.toLowerCase() !==
    localDistributor.toLowerCase()
  ) {
    throw new Error("Wrong distributor");
  }

  const recoveredAddress = await recoverTypedDataAddress({
    domain,
    types: TRANSFER_AUTHORIZATION_TYPES,
    primaryType: "TransferAuthorization",
    message: authorization,
    signature,
  });

  if (
    recoveredAddress.toLowerCase() !==
    authorization.manufacturer.toLowerCase()
  ) {
    throw new Error("Invalid manufacturer signature");
  }

  console.log("Manufacturer signature: VALID");
  console.log("Distributor identity: VALID");

  // =====================================
  // 3. CHECK NONCE, THEN ENSURE RECEIPT (UNDER THE STORE LOCK)
  // =====================================

  const dataDirectory = defaultDataDirectory();
  const queuePath = join(dataDirectory, EVENTS_FILE);

  const { event: newEvent, created } = await withOfflineStore(
    dataDirectory,
    async (store): Promise<{ event: PendingEvent; created: boolean }> => {
      if (store.recovered) {
        console.log("Completed an interrupted earlier commit.");
      }

      console.log("\n2. CHECKING PREVIOUS AUTHORIZATION");

      const key = nonceKey(authorization.manufacturer, authorization.nonce);

      const acceptedNonce = store.nonces.find(
        (record) =>
          nonceKey(record.manufacturer, record.nonce) === key &&
          record.serialNumber === authorization.serialNumber
      );

      if (!acceptedNonce) {
        throw new Error(
          "Authorization has not been accepted by the local verifier"
        );
      }

      console.log("Previously verified nonce: FOUND");

      // Expiry is judged at acceptance time, when the verifier checked it.
      // A receipt for an authorization accepted in time must still be
      // recordable later, otherwise it would be lost: the nonce is
      // already used and cannot be verified again.
      const acceptedAtSeconds = BigInt(
        Math.floor(Date.parse(acceptedNonce.acceptedAt) / 1000)
      );

      if (authorization.expiresAt < acceptedAtSeconds) {
        throw new Error("Authorization expired");
      }

      console.log("Authorization expiry (at acceptance): VALID");

      console.log("\n3. CHECKING EVENT QUEUE");

      const receiptInput = {
        gtin: authorization.gtin,
        serialNumber: authorization.serialNumber,
        batchNumber: authorization.batchNumber,
        manufacturer: authorization.manufacturer,
        distributor: authorization.distributor,
        nonce: authorization.nonce,
        chainId: domain.chainId,
        contractAddress: domain.verifyingContract,
        receiptTimestamp: acceptedNonce.acceptedAt,
      };

      const candidate = buildReceiptEvent(receiptInput);
      const events = store.events;

      // One receipt event per manufacturer + nonce.
      const existingEvent = events.find(
        (event) => event.eventId.toLowerCase() === candidate.eventId.toLowerCase()
      );

      if (existingEvent) {
        if (!isSameReceipt(existingEvent, receiptInput)) {
          throw new Error(
            `Receipt event ${existingEvent.eventId} already exists with ` +
              `different details (status: ${existingEvent.status}). Nothing was changed.`
          );
        }

        return { event: existingEvent, created: false };
      }

      // =====================================
      // 4. RECORD OFFLINE RECEIPT
      // =====================================

      console.log("\n4. RECORDING OFFLINE RECEIPT");

      await store.commit({ events: [...events, candidate] });

      return { event: candidate, created: true };
    }
  );

  // =====================================
  // 5. DISPLAY RESULT
  // =====================================

  console.log(
    created
      ? "Receipt recorded."
      : "Receipt was already queued; nothing was changed."
  );
  console.log("Event ID:", newEvent.eventId);
  console.log("Medicine:", newEvent.serialNumber);
  console.log("Event:", newEvent.eventType);
  console.log("Receipt time (recorded locally):", newEvent.receiptTimestamp);
  console.log("Status:", newEvent.status);

  console.log("\n===== OFFLINE RECEIPT RESULTS =====");

  console.log("Authorization verification: SUCCESS");
  console.log("Nonce database check: SUCCESS");
  console.log("Duplicate event check: SUCCESS");
  console.log("Offline receipt recording: SUCCESS");

  console.log("\nEvent saved to:");
  console.log(queuePath);

  console.log(
    "\nSUCCESS: Offline receipt added to pending synchronization queue!"
  );

  console.log(
    "\nNOTE: This is a locally recorded receipt claim. " +
    "It is not yet a blockchain-confirmed receipt."
  );
}

main().catch((error) => {
  console.error("\nOffline receipt failed:", sanitizedMessage(error));
  process.exitCode = 1;
});
