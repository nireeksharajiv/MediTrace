
import { recoverTypedDataAddress } from "viem";

import { connectMediTrace } from "./lib/connect.js";
import { TRANSFER_AUTHORIZATION_TYPES } from "./lib/trusted-domain.js";
import { formatError } from "./lib/sanitize-error.js";

async function main() {
  // Validates chain ID, contract code and EIP-712 domain before continuing.
  const { publicClient, profile, contractAddress, wallet } =
    await connectMediTrace();

  const manufacturer = wallet("manufacturer");

  const chainId = await publicClient.getChainId();

  // Authorization validity: one hour
  const currentTime = Math.floor(Date.now() / 1000);
  const expiresAt = BigInt(currentTime + 3600);

  // EIP-712 domain
  const domain = {
    name: profile.eip712.name,
    version: profile.eip712.version,
    chainId,
    verifyingContract: contractAddress,
  };

  // Structured authorization fields
  const types = TRANSFER_AUTHORIZATION_TYPES;

  const configuredDistributor = profile.actors.distributor;
  const configuredManufacturer = profile.actors.manufacturers[0];

  const authorization = {
    gtin: "08901234560013",
    serialNumber: "SN100001",
    batchNumber: "BAT2026001",
    manufacturer: manufacturer.account.address,
    distributor: configuredDistributor,
    nonce: 1n,
    expiresAt,
  };

  console.log("\n===== MEDiTRACE SECURE AUTHORIZATION =====");

  console.log("\n1. AUTHORIZATION DETAILS");
  console.log("GTIN:", authorization.gtin);
  console.log("Serial:", authorization.serialNumber);
  console.log("Batch:", authorization.batchNumber);
  console.log("Manufacturer:", authorization.manufacturer);
  console.log("Distributor:", authorization.distributor);
  console.log("Nonce:", authorization.nonce.toString());
  console.log("Expiry:", new Date(Number(expiresAt) * 1000).toISOString());
  console.log("Chain ID:", chainId);
  console.log("Contract:", contractAddress);

  // Manufacturer signs the structured authorization
  const signature = await manufacturer.signTypedData({
    account: manufacturer.account,
    domain,
    types,
    primaryType: "TransferAuthorization",
    message: authorization,
  });

  console.log("\n2. DIGITAL SIGNATURE");
  console.log(signature);

  // Recover the signer from the signed authorization
  const recoveredAddress = await recoverTypedDataAddress({
    domain,
    types,
    primaryType: "TransferAuthorization",
    message: authorization,
    signature,
  });

  const isValid =
    recoveredAddress.toLowerCase() ===
    manufacturer.account.address.toLowerCase();

  console.log("\n3. SIGNATURE VERIFICATION");
  console.log("Recovered signer:", recoveredAddress);
  console.log("Signature valid:", isValid);

  if (!isValid) {
    throw new Error("Authorization signature invalid");
  }

  // Test recipient tampering
  const modifiedAuthorization = {
    ...authorization,
    distributor:
      configuredDistributor === authorization.distributor
        ? configuredManufacturer
        : configuredDistributor,
  };

  const modifiedSigner = await recoverTypedDataAddress({
    domain,
    types,
    primaryType: "TransferAuthorization",
    message: modifiedAuthorization,
    signature,
  });

  const modifiedValid =
    modifiedSigner.toLowerCase() ===
    manufacturer.account.address.toLowerCase();

  console.log("\n4. RECIPIENT TAMPERING TEST");
  console.log("Original distributor:", authorization.distributor);
  console.log("Modified distributor:", modifiedAuthorization.distributor);
  console.log("Modified authorization valid:", modifiedValid);

  if (modifiedValid) {
    throw new Error("Tampered authorization was accepted");
  }

  // Check expiry locally
  const isExpired = BigInt(Math.floor(Date.now() / 1000)) > expiresAt;

  console.log("\n5. EXPIRY CHECK");
  console.log("Authorization expired:", isExpired);

  console.log("\nSUCCESS: Structured authorization signed and verified!");
  console.log("Recipient modification correctly rejected.");
}

main().catch((error) => {
  console.error("\nAuthorization test failed:", formatError(error));
  process.exitCode = 1;
});
