
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { connectMediTrace } from "./lib/connect.js";
import { TRANSFER_AUTHORIZATION_TYPES } from "./lib/trusted-domain.js";
import { formatError } from "./lib/sanitize-error.js";

async function main() {
  console.log("\n===== MEDiTRACE AUTHORIZATION PACKET GENERATOR =====");

  // Connect to local Hardhat network. Validates chain ID, contract code
  // and EIP-712 domain before anything is signed.
  const { publicClient, profile, contractAddress, wallet } =
    await connectMediTrace();

  const chainId = await publicClient.getChainId();

  const manufacturer = wallet("manufacturer");
  const distributor = wallet("distributor");

  // Medicine details
  const gtin = "08901234560013";
  const serialNumber = "SN100005";
  const batchNumber = "BAT2026001";

  // Authorization details
  const nonce = 1005n;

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

  // Must match the Solidity contract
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

  // Manufacturer signs the authorization
  console.log("\n1. GENERATING MANUFACTURER SIGNATURE");

  const signature = await manufacturer.signTypedData({
    account: manufacturer.account,
    domain,
    types,
    primaryType: "TransferAuthorization",
    message: authorization,
  });

  console.log("Signature generated successfully");

  // Create portable JSON packet
  const packet = {
    packetVersion: "1.0",
    protocol: "MediTrace-EIP712",

    domain: {
      name: domain.name,
      version: domain.version,
      chainId: domain.chainId,
      verifyingContract: domain.verifyingContract,
    },

    authorization: {
      gtin: authorization.gtin,
      serialNumber: authorization.serialNumber,
      batchNumber: authorization.batchNumber,
      manufacturer: authorization.manufacturer,
      distributor: authorization.distributor,
      nonce: authorization.nonce.toString(),
      expiresAt: authorization.expiresAt.toString(),
    },

    signature,

    createdAt: new Date().toISOString(),
  };

  // Save packet
  const outputDirectory = join(process.cwd(), "packets");

  await mkdir(outputDirectory, { recursive: true });

  const filePath = join(
    outputDirectory,
    `authorization-${serialNumber}.json`
  );

  await writeFile(
    filePath,
    JSON.stringify(packet, null, 2),
    "utf8"
  );

  console.log("\n2. AUTHORIZATION PACKET CREATED");

  console.log("Medicine Serial:", serialNumber);
  console.log("Manufacturer:", authorization.manufacturer);
  console.log("Distributor:", authorization.distributor);
  console.log("Nonce:", nonce.toString());
  console.log("Expiry:", expiresAt.toString());

  console.log("\nPacket saved at:");
  console.log(filePath);

  console.log(
    "\nSUCCESS: MediTrace authorization packet generated!"
  );
}

main().catch((error) => {
  console.error("\nPacket generation failed:", formatError(error));
  process.exitCode = 1;
});
