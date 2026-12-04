
import { connectMediTrace } from "./lib/connect.js";
import { formatError } from "./lib/sanitize-error.js";

async function main() {
  // Validates chain ID, contract code and EIP-712 domain before continuing.
  const { viem, publicClient, contractAddress, wallet } =
    await connectMediTrace();

  const admin = wallet("admin");
  const manufacturer = wallet("manufacturer");
  const distributor = wallet("distributor");

  const contract = await viem.getContractAt(
    "contracts/MediTrace.sol:MediTrace",
    contractAddress
  );

  console.log("\n===== MEDiTRACE ROLE SETUP =====");

  console.log("Admin:", admin.account.address);
  console.log("Manufacturer:", manufacturer.account.address);
  console.log("Distributor:", distributor.account.address);
  console.log("Contract:", contractAddress);

  const currentAdmin = await contract.read.admin();

  if (
    currentAdmin.toLowerCase() !==
    admin.account.address.toLowerCase()
  ) {
    throw new Error("Connected account is not the contract admin");
  }

  // Authorize manufacturer if not already authorized
  const manufacturerAuthorized =
    await contract.read.manufacturers([
      manufacturer.account.address,
    ]);

  if (!manufacturerAuthorized) {
    const hash = await contract.write.authorizeManufacturer(
      [manufacturer.account.address],
      { account: admin.account }
    );

    await publicClient.waitForTransactionReceipt({ hash });

    console.log("Manufacturer authorization: SUCCESS");
  } else {
    console.log("Manufacturer already authorized");
  }

  // Authorize distributor if not already authorized
  const distributorAuthorized =
    await contract.read.distributors([
      distributor.account.address,
    ]);

  if (!distributorAuthorized) {
    const hash = await contract.write.authorizeDistributor(
      [distributor.account.address],
      { account: admin.account }
    );

    await publicClient.waitForTransactionReceipt({ hash });

    console.log("Distributor authorization: SUCCESS");
  } else {
    console.log("Distributor already authorized");
  }

  // Verify permissions
  const verifyManufacturer =
    await contract.read.manufacturers([
      manufacturer.account.address,
    ]);

  const verifyDistributor =
    await contract.read.distributors([
      distributor.account.address,
    ]);

  console.log("\n===== PERMISSION VERIFICATION =====");
  console.log("Manufacturer authorized:", verifyManufacturer);
  console.log("Distributor authorized:", verifyDistributor);

  if (!verifyManufacturer || !verifyDistributor) {
    throw new Error("Role verification failed");
  }

  console.log("\nSUCCESS: MediTrace roles restored!");
}

main().catch((error) => {
  console.error("\nRole setup failed:", formatError(error));
  process.exitCode = 1;
});
