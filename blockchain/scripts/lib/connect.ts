import { network } from "hardhat";

import { loadProfile, type MediTraceProfile } from "./config.js";
import { assertDeployment, resolveActor } from "./deployment.js";

export type HardhatViem = Awaited<ReturnType<typeof network.connect>>["viem"];
type WalletClients = Awaited<ReturnType<HardhatViem["getWalletClients"]>>;
export type MediTraceWallet = WalletClients[number];

export type ActorRole = "admin" | "manufacturer" | "distributor";

/**
 * Connects to the selected Hardhat network and validates the configured
 * MediTrace deployment before returning. Every online script must use this
 * instead of calling network.connect() directly.
 *
 * The configuration profile is the Hardhat network name, so scripts must be
 * run with --network localhost.
 */
export async function connectMediTrace() {
  const connection = await network.connect();
  const profile: MediTraceProfile = loadProfile(connection.networkName);
  const viem = connection.viem;
  const publicClient = await viem.getPublicClient();

  await assertDeployment(publicClient, profile);

  const wallets = await viem.getWalletClients();

  const actorAddress = (role: ActorRole) =>
    role === "admin"
      ? profile.actors.admin
      : role === "manufacturer"
        ? profile.actors.manufacturers[0]
        : profile.actors.distributor;

  return {
    viem,
    publicClient,
    profile,
    contractAddress: profile.contractAddress,
    chainId: profile.chainId,
    /** Wallet of a configured actor; throws if that account is unavailable. */
    wallet: (role: ActorRole): MediTraceWallet =>
      resolveActor(wallets, actorAddress(role), role),
  };
}
