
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
  nonceKey,
  NONCES_FILE,
  withOfflineStore,
  type UsedNonce,
} from "./lib/offline-store.js";
import { sanitizedMessage } from "./lib/sanitize-error.js";

async function main() {
  console.log("\n===== MEDiTRACE PERSISTENT OFFLINE VERIFICATION =====");

  // =====================================
  // 1. LOAD AUTHORIZATION PACKET
  // =====================================

  const packetPath = join(
    process.cwd(),
    "packets",
    "authorization-SN100005.json"
  );

  const packetContent = await readFile(packetPath, "utf8");
  const packet = JSON.parse(packetContent);

  if (
    packet.packetVersion !== "1.0" ||
    packet.protocol !== "MediTrace-EIP712"
  ) {
    throw new Error("Invalid authorization packet format");
  }

  console.log("\n1. AUTHORIZATION PACKET LOADED");

  // =====================================
  // 2. EXTRACT SIGNED INFORMATION
  // =====================================

  // The packet's domain must match the trusted deployment. The trusted
  // domain (not the packet's) is used for signature recovery below.
  // This runs before anything is written to the nonce database.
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

  console.log("Medicine:", authorization.serialNumber);

  // =====================================
  // 3. VERIFY TRUSTED PARTICIPANTS
  // =====================================

  console.log("\n2. VERIFYING PARTICIPANTS");

  // Development-only trusted manufacturer registry and local distributor
  // identity, from the trusted network configuration.
  const { actors } = loadProfile(OFFLINE_PROFILE);

  const trustedManufacturers: readonly Address[] = actors.manufacturers;

  const localDistributor: Address = actors.distributor;

  const isTrustedManufacturer = trustedManufacturers.some(
    (address) =>
      address.toLowerCase() ===
      authorization.manufacturer.toLowerCase()
  );

  if (!isTrustedManufacturer) {
    throw new Error("Untrusted manufacturer");
  }

  if (
    authorization.distributor.toLowerCase() !==
    localDistributor.toLowerCase()
  ) {
    throw new Error("Wrong distributor");
  }

  console.log("Manufacturer: VALID");
  console.log("Distributor: VALID");

  // =====================================
  // 4. VERIFY EXPIRY
  // =====================================

  // This is the expiry of the transfer authorization, not of the
  // medicine: TransferAuthorization does not bind the medicine's expiry
  // date (see OFFLINE_SYNC.md, "Design limitations").
  console.log("\n3. CHECKING AUTHORIZATION EXPIRY");

  const currentTime = BigInt(
    Math.floor(Date.now() / 1000)
  );

  if (authorization.expiresAt < currentTime) {
    throw new Error("Authorization expired");
  }

  console.log("Authorization expiry: VALID (does not check the medicine's expiry date)");

  // =====================================
  // 5. VERIFY EIP-712 SIGNATURE
  // =====================================

  console.log("\n4. VERIFYING DIGITAL SIGNATURE");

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

  console.log("Signature: VALID");

  // =====================================
  // 6. CHECK NONCE AND ACCEPT (ONE ATOMIC STEP)
  // =====================================

  console.log("\n5. CHECKING PERSISTENT NONCE DATABASE");

  // The nonce and its PENDING_SYNC receipt are committed together under
  // an exclusive lock. If the process stops part-way, the next access
  // completes the commit, so an accepted nonce never lacks its receipt.
  const dataDirectory = defaultDataDirectory();

  const receipt = await withOfflineStore(dataDirectory, async (store) => {
    if (store.recovered) {
      console.log("Completed an interrupted earlier commit.");
    }

    // Manufacturer + nonce uniquely identifies this
    // authorization nonce within this local registry.
    const key = nonceKey(authorization.manufacturer, authorization.nonce);
    const usedNonces = store.nonces;

    if (usedNonces.some((record) => nonceKey(record.manufacturer, record.nonce) === key)) {
      throw new Error(
        "REPLAY REJECTED: This authorization nonce was already used on this device"
      );
    }

    console.log("Nonce:", authorization.nonce.toString());
    console.log("Nonce is unused on this device");

    const acceptedAt = new Date().toISOString();

    const event = buildReceiptEvent({
      gtin: authorization.gtin,
      serialNumber: authorization.serialNumber,
      batchNumber: authorization.batchNumber,
      manufacturer: authorization.manufacturer,
      distributor: authorization.distributor,
      nonce: authorization.nonce,
      chainId: domain.chainId,
      contractAddress: domain.verifyingContract,
      receiptTimestamp: acceptedAt,
    });

    const events = store.events;

    // A receipt without its nonce means the data was edited by hand.
    // Refuse rather than create a second receipt.
    const existing = events.find(
      (candidate) => candidate.eventId.toLowerCase() === event.eventId.toLowerCase()
    );

    if (existing) {
      throw new Error(
        `Receipt event already exists with status: ${existing.status}, ` +
          `but its nonce is missing from ${NONCES_FILE}. Nothing was changed.`
      );
    }

    console.log("\n6. SAVING NONCE AND RECEIPT TO LOCAL DATABASE");

    const newRecord: UsedNonce = {
      manufacturer: authorization.manufacturer,
      nonce: authorization.nonce.toString(),
      serialNumber: authorization.serialNumber,
      acceptedAt,
    };

    await store.commit({
      nonces: [...usedNonces, newRecord],
      events: [...events, event],
    });

    return event;
  });

  console.log("Nonce successfully saved");
  console.log("Database:", join(dataDirectory, NONCES_FILE));
  console.log("Receipt queued:", receipt.status, receipt.eventId);
  console.log("Queue:", join(dataDirectory, EVENTS_FILE));

  // =====================================
  // 7. FINAL RESULTS
  // =====================================

  console.log("\n===== FINAL VERIFICATION RESULTS =====");

  console.log("Packet format: SUCCESS");
  console.log("Manufacturer verification: SUCCESS");
  console.log("Distributor verification: SUCCESS");
  console.log("Authorization expiry validation: SUCCESS");
  console.log("Digital signature: SUCCESS");
  console.log("Persistent nonce check: SUCCESS");
  console.log("Nonce storage: SUCCESS");
  console.log("Receipt queued: SUCCESS");

  console.log(
    "\nSUCCESS: Offline authorization accepted and stored!"
  );
}

main().catch((error) => {
  console.error("\nOffline verification failed:", sanitizedMessage(error));
  process.exitCode = 1;
});
