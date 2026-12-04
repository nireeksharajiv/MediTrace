
import { network } from "hardhat";

import { loadProfile } from "./lib/config.js";
import { deployAtConfiguredAddress } from "./lib/local-deployment.js";
import { sanitizedMessage } from "./lib/sanitize-error.js";

/**
 * Deploys MediTrace at the configured localhost address on a fresh local
 * Hardhat node. Run it first, before any other script:
 *
 *   npx hardhat run scripts/deploy-local.ts --network localhost
 *
 * See DEPLOYMENT.md for the full procedure.
 */
async function main() {
  console.log("\n===== MEDiTRACE LOCAL DEPLOYMENT =====");

  const connection = await network.connect();
  const profile = loadProfile(connection.networkName);

  console.log("Network:", profile.name);
  console.log("Chain ID:", profile.chainId);
  console.log("Deployer:", profile.deployment.deployer);
  console.log("Configured address:", profile.contractAddress);

  const result = await deployAtConfiguredAddress(connection.viem, profile);

  console.log(
    result === "deployed"
      ? "\nSUCCESS: MediTrace deployed and validated at the configured address!"
      : "\nSUCCESS: Existing MediTrace deployment validated."
  );
}

main().catch((error) => {
  console.error("\nLocal deployment failed:", sanitizedMessage(error));
  process.exitCode = 1;
});
