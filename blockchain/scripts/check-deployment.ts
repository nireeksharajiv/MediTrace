
import { connectMediTrace } from "./lib/connect.js";
import { formatError } from "./lib/sanitize-error.js";

async function main() {
  // Validates chain ID, contract code and EIP-712 domain before continuing.
  const { viem, publicClient, contractAddress } = await connectMediTrace();

  // Connect to the deployed MediTrace contract
  const contract = await viem.getContractAt(
    "contracts/MediTrace.sol:MediTrace",
    contractAddress
  );

  // Read admin address
  const admin = await contract.read.admin();

  // Read blockchain network ID
  const chainId = await publicClient.getChainId();

  console.log("\n===== MEDiTRACE DEPLOYMENT CHECK =====");

  console.log("Network Chain ID:", chainId);
  console.log("Contract Address:", contractAddress);
  console.log("Admin Address:", admin);

  console.log("\nSUCCESS: MediTrace contract is accessible!");
}

main().catch((error) => {
  console.error("\nDeployment check failed:", formatError(error));
  process.exitCode = 1;
});
