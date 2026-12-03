
import {
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from "viem";

import {
  readFile,
  writeFile,
  mkdir,
  rename,
} from "node:fs/promises";

import { join } from "node:path";

import {
  assertTrustedDomain,
  TRANSFER_AUTHORIZATION_TYPES,
} from "./lib/trusted-domain.js";
import { loadProfile, OFFLINE_PROFILE } from "./lib/config.js";

interface UsedNonce {
  manufacturer: string;
  nonce: string;
  serialNumber: string;
  acceptedAt: string;
}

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

  console.log("\n3. CHECKING EXPIRY");

  const currentTime = BigInt(
    Math.floor(Date.now() / 1000)
  );

  if (authorization.expiresAt < currentTime) {
    throw new Error("Authorization expired");
  }

  console.log("Expiry: VALID");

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
  // 6. LOAD PERSISTENT NONCE DATABASE
  // =====================================

  console.log("\n5. CHECKING PERSISTENT NONCE DATABASE");

  const dataDirectory = join(process.cwd(), "data");

  const databasePath = join(
    dataDirectory,
    "used-nonces.json"
  );

  await mkdir(dataDirectory, { recursive: true });

  let usedNonces: UsedNonce[] = [];

  try {
    const databaseContent = await readFile(
      databasePath,
      "utf8"
    );

    usedNonces = JSON.parse(databaseContent);

    if (!Array.isArray(usedNonces)) {
      throw new Error("Invalid nonce database format");
    }
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      usedNonces = [];
    } else {
      throw error;
    }
  }

  // Manufacturer + nonce uniquely identifies this
  // authorization nonce within this local registry.

  const nonceKey =
    `${authorization.manufacturer.toLowerCase()}:${authorization.nonce}`;

  const alreadyUsed = usedNonces.some(
    (record) =>
      `${record.manufacturer.toLowerCase()}:${record.nonce}` ===
      nonceKey
  );

  if (alreadyUsed) {
    throw new Error(
      "REPLAY REJECTED: This authorization nonce was already used on this device"
    );
  }

  console.log("Nonce:", authorization.nonce.toString());
  console.log("Nonce is unused on this device");

  // =====================================
  // 7. SAVE NONCE PERMANENTLY
  // =====================================

  console.log("\n6. SAVING NONCE TO LOCAL DATABASE");

  const newRecord: UsedNonce = {
    manufacturer: authorization.manufacturer,
    nonce: authorization.nonce.toString(),
    serialNumber: authorization.serialNumber,
    acceptedAt: new Date().toISOString(),
  };

  usedNonces.push(newRecord);

  // Write a temporary file, then rename it.
  // This reduces the chance of a partially written database.

  const temporaryPath = `${databasePath}.tmp`;

  await writeFile(
    temporaryPath,
    JSON.stringify(usedNonces, null, 2),
    "utf8"
  );

  await rename(temporaryPath, databasePath);

  console.log("Nonce successfully saved");
  console.log("Database:", databasePath);

  // =====================================
  // 8. FINAL RESULTS
  // =====================================

  console.log("\n===== FINAL VERIFICATION RESULTS =====");

  console.log("Packet format: SUCCESS");
  console.log("Manufacturer verification: SUCCESS");
  console.log("Distributor verification: SUCCESS");
  console.log("Expiry validation: SUCCESS");
  console.log("Digital signature: SUCCESS");
  console.log("Persistent nonce check: SUCCESS");
  console.log("Nonce storage: SUCCESS");

  console.log(
    "\nSUCCESS: Offline authorization accepted and stored!"
  );
}

main().catch((error) => {
  console.error("\nOffline verification failed:", error.message);
  process.exitCode = 1;
});
