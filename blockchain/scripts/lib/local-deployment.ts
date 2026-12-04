import type { HardhatViem } from "./connect.js";
import type { MediTraceProfile } from "./config.js";
import {
  assertDeployment,
  DeploymentValidationError,
  resolveActor,
} from "./deployment.js";

export const CONTRACT_NAME = "contracts/MediTrace.sol:MediTrace";

/** Local development chains only (Hardhat). */
const LOCAL_CHAIN_IDS = new Set([31337]);

export type LocalDeploymentResult = "already-deployed" | "deployed";

/**
 * Reproducibly deploys MediTrace at the configured address on a local node.
 *
 * A CREATE address depends only on the deployer and its nonce. The
 * configured address is the deployer's contract at deployment.deployerNonce
 * (3 for localhost: the historical V2 deployment was the deployer's fourth
 * transaction). On a fresh node this advances the deployer to that nonce
 * with zero-value self-transfers, which deploy nothing and change no
 * contract state, then deploys MediTrace with no constructor arguments.
 *
 * Idempotent: if a valid MediTrace deployment is already at the address,
 * nothing is sent. Fails without sending anything if the deployer has
 * already used the target nonce for something else.
 */
export async function deployAtConfiguredAddress(
  viem: HardhatViem,
  profile: MediTraceProfile,
  log: (message: string) => void = console.log
): Promise<LocalDeploymentResult> {
  if (!LOCAL_CHAIN_IDS.has(profile.chainId)) {
    throw new DeploymentValidationError(
      `local deployment is only for local development chains, ` +
        `not chain ${profile.chainId}`
    );
  }

  const publicClient = await viem.getPublicClient();
  const chainId = await publicClient.getChainId();

  if (chainId !== profile.chainId) {
    throw new DeploymentValidationError(
      `connected chain ID ${chainId} does not match the configured ` +
        `chain ID ${profile.chainId} for "${profile.name}"`
    );
  }

  const target = profile.contractAddress;
  const targetNonce = profile.deployment.deployerNonce;
  const existingCode = await publicClient.getCode({ address: target });

  if (existingCode !== undefined && existingCode !== "0x") {
    await assertDeployment(publicClient, profile);
    log(`MediTrace is already deployed at ${target}; nothing sent.`);
    return "already-deployed";
  }

  const deployer = resolveActor(
    await viem.getWalletClients(),
    profile.deployment.deployer,
    "deployer"
  );
  const deployerAddress = deployer.account.address;

  let nonce = await publicClient.getTransactionCount({
    address: deployerAddress,
    blockTag: "pending",
  });

  if (nonce > targetNonce) {
    throw new DeploymentValidationError(
      `the deployer ${deployerAddress} is at nonce ${nonce}, past the ` +
        `configured deployment nonce ${targetNonce}, and ${target} is empty. ` +
        `This node can no longer produce the configured address. Restart ` +
        `the Hardhat node and run the deployment before any other transaction.`
    );
  }

  while (nonce < targetNonce) {
    const hash = await deployer.sendTransaction({
      account: deployer.account,
      to: deployerAddress,
      value: 0n,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });

    if (receipt.status !== "success") {
      throw new DeploymentValidationError(`nonce advance transaction ${hash} failed`);
    }

    log(`Advanced deployer nonce ${nonce} -> ${nonce + 1} (zero-value self-transfer ${hash})`);
    nonce += 1;
  }

  const contract = await viem.deployContract(CONTRACT_NAME, [], {
    client: { wallet: deployer },
  });

  if (contract.address.toLowerCase() !== target.toLowerCase()) {
    throw new DeploymentValidationError(
      `MediTrace was deployed at ${contract.address}, not the configured ${target}`
    );
  }

  await assertDeployment(publicClient, profile);
  log(`MediTrace deployed at ${contract.address} (deployer nonce ${targetNonce}).`);
  return "deployed";
}
