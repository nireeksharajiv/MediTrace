
import { recoverTypedDataAddress } from "viem";

import { connectMediTrace } from "./lib/connect.js";
import { TRANSFER_AUTHORIZATION_TYPES } from "./lib/trusted-domain.js";
import { formatError } from "./lib/sanitize-error.js";

async function main() {
  console.log("\n===== MEDiTRACE OFFLINE AUTHORIZATION TEST =====");

  // Connect to Hardhat only once to obtain test wallets
  // and the chain ID used when signing. Validates chain ID, contract
  // code and EIP-712 domain before continuing.
  const { publicClient, profile, contractAddress, wallet } =
    await connectMediTrace();

  const chainId = await publicClient.getChainId();

  const manufacturer = wallet("manufacturer");
  const distributor = wallet("distributor");

  const gtin = "08901234560013";
  const serialNumber = "SN100004";
  const batchNumber = "BAT2026001";
  const nonce = 1004n;

  const expiresAt = BigInt(
    Math.floor(Date.now() / 1000) + 3600
  );

  // EIP-712 domain
  const domain = {
    name: profile.eip712.name,
    version: profile.eip712.version,
    chainId,
    verifyingContract: contractAddress,
  };

  // Must match the Solidity TransferAuthorization structure
  const types = TRANSFER_AUTHORIZATION_TYPES;

  const authorization = {
    gtin,
    serialNumber,
    batchNumber,
    manufacturer: manufacturer.account.address,
    distributor: distributor.account.address,
    nonce,
    expiresAt,
  };

  // =====================================
  // 1. MANUFACTURER SIGNS AUTHORIZATION
  // =====================================

  console.log("\n1. MANUFACTURER SIGNS AUTHORIZATION");

  const signature = await manufacturer.signTypedData({
    account: manufacturer.account,
    domain,
    types,
    primaryType: "TransferAuthorization",
    message: authorization,
  });

  console.log("Signature generated successfully");

  // =====================================
  // 2. VERIFY MANUFACTURER SIGNATURE
  // =====================================

  console.log("\n2. VERIFYING MANUFACTURER SIGNATURE");

  const recoveredAddress = await recoverTypedDataAddress({
    domain,
    types,
    primaryType: "TransferAuthorization",
    message: authorization,
    signature,
  });

  console.log("Expected:", authorization.manufacturer);
  console.log("Recovered:", recoveredAddress);

  if (
    recoveredAddress.toLowerCase() !==
    authorization.manufacturer.toLowerCase()
  ) {
    throw new Error("Invalid manufacturer signature");
  }

  console.log("Manufacturer signature: VALID");

  // =====================================
  // 3. VERIFY DISTRIBUTOR
  // =====================================

  console.log("\n3. VERIFYING INTENDED DISTRIBUTOR");

  if (
    authorization.distributor.toLowerCase() !==
    distributor.account.address.toLowerCase()
  ) {
    throw new Error("Wrong distributor");
  }

  console.log("Distributor verification: SUCCESS");

  // =====================================
  // 4. VERIFY EXPIRY
  // =====================================

  console.log("\n4. VERIFYING AUTHORIZATION EXPIRY");

  const currentTime = BigInt(
    Math.floor(Date.now() / 1000)
  );

  if (authorization.expiresAt < currentTime) {
    throw new Error("Authorization expired");
  }

  console.log("Expiry verification: SUCCESS");

  // =====================================
  // 5. SIMULATE LOCAL NONCE CHECK
  // =====================================

  console.log("\n5. TESTING LOCAL NONCE PROTECTION");

  // Demonstration only: this set exists only in memory.
  // It must later be replaced with persistent secure storage.

  const usedNonces = new Set<string>();

  const nonceKey =
    `${authorization.manufacturer.toLowerCase()}:${nonce}`;

  if (usedNonces.has(nonceKey)) {
    throw new Error("Authorization already used");
  }

  usedNonces.add(nonceKey);

  console.log("Nonce:", nonce.toString());
  console.log("Nonce accepted locally");

  // Test reuse
  if (usedNonces.has(nonceKey)) {
    console.log("Duplicate nonce correctly detected locally");
  } else {
    throw new Error("Duplicate nonce was not detected");
  }

  // =====================================
  // 6. FINAL RESULTS
  // =====================================

  console.log("\n===== FINAL OFFLINE TEST RESULTS =====");

  console.log("Signature verification: SUCCESS");
  console.log("Distributor verification: SUCCESS");
  console.log("Expiry validation: SUCCESS");
  console.log("Local nonce validation: SUCCESS");
  console.log("Duplicate nonce detection: SUCCESS");

  console.log(
    "\nSUCCESS: Offline authorization verification completed!"
  );

  console.log(
    "\nNOTE: This is a local simulation. " +
    "The nonce set is temporary and does not establish " +
    "global authorization freshness."
  );
}

main().catch((error) => {
  console.error("\nOffline authorization test failed:", formatError(error));
  process.exitCode = 1;
});
