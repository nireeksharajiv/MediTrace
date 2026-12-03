import {
  BaseError,
  ContractFunctionRevertedError,
  encodeAbiParameters,
  getAddress,
  keccak256,
  parseAbiParameters,
  type Address,
  type Hash,
} from "viem";

import type { MediTraceProfile } from "./config.js";
import type { HardhatViem, MediTraceWallet } from "./connect.js";
import type { OfflineStore, PendingEvent } from "./offline-store.js";

/**
 * Reliable synchronization of queued offline receipts to the blockchain.
 *
 * Rules:
 *   - Before a receipt transaction is sent, the sending account and the
 *     nonce it will use are saved (status SYNCING). The transaction hash is
 *     saved as soon as the node returns it. After a crash, the next run
 *     uses them to decide whether that transaction was mined, is still
 *     pending, or was never sent / dropped.
 *   - A new transaction is only sent when the earlier one provably cannot
 *     be mined (its nonce was used by another transaction, or it is not in
 *     the node and the nonce is still free, in which case the same nonce is
 *     reused). A receipt is therefore never submitted twice.
 *   - The contract is simulated before sending, so a transaction that
 *     would revert is not sent.
 *   - Failures are classified. Only permanent ones (the receipt can never
 *     be applied) reject an event. Temporary ones (RPC errors, timeouts,
 *     medicine not yet dispatched) and ones that need action (distributor
 *     not authorized) keep it queued, and nothing about a pending
 *     submission is discarded.
 *   - The chain is the source of truth: an event is CONFIRMED only when
 *     the medicine is Received by this distributor and the receipt event
 *     log is found with the required confirmations. A receipt made outside
 *     this script is reconciled from that log.
 */

export const CONTRACT_NAME = "contracts/MediTrace.sol:MediTrace";

/** Contract Status enum. */
export const MedicineStatus = {
  None: 0,
  Registered: 1,
  Dispatched: 2,
  Received: 3,
} as const;

export type FailureKind = "TEMPORARY" | "ACTION_REQUIRED" | "PERMANENT";

export interface Submission {
  from: string;
  nonce: number;
  preparedAt: string;
  hash?: string;
  submittedAt?: string;
}

/** Fields the sync engine adds to a PendingEvent (all optional). */
export interface SyncFields {
  submission?: Submission;
  attempts?: number;
  lastAttemptAt?: string;
  lastErrorKind?: FailureKind;
  confirmedBy?: "SUBMISSION" | "RECONCILED";
}

export type SyncEvent = PendingEvent & SyncFields;

async function mediTraceContract(viem: HardhatViem, address: Address) {
  return viem.getContractAt(CONTRACT_NAME, address);
}

export type MediTraceAbi = Awaited<ReturnType<typeof mediTraceContract>>["abi"];
export type SyncPublicClient = Awaited<ReturnType<HardhatViem["getPublicClient"]>>;

export async function getMediTraceAbi(viem: HardhatViem, address: Address): Promise<MediTraceAbi> {
  return (await mediTraceContract(viem, address)).abi;
}

export interface SyncContext {
  publicClient: SyncPublicClient;
  distributor: MediTraceWallet;
  profile: MediTraceProfile;
  abi: MediTraceAbi;
}

/** Test hook: simulate the process stopping at a point of a submission. */
export type SyncFaultPoint = "after-intent" | "after-broadcast" | "after-hash";

export class SimulatedSyncCrash extends Error {
  constructor(point: SyncFaultPoint) {
    super(`simulated crash ${point}`);
    this.name = "SimulatedSyncCrash";
  }
}

export interface SyncOptions {
  /** Blocks required on top of the receipt block, inclusive (default 1). */
  confirmations?: number;
  /** How long to wait for a submitted transaction (default 60 s). */
  receiptTimeoutMs?: number;
  /** Attempts for each read-only RPC call within one run (default 3). */
  readAttempts?: number;
  /** Base delay between read attempts (default 250 ms, doubled each time). */
  retryDelayMs?: number;
  /** First block searched for receipt event logs (default 0). */
  logsFromBlock?: bigint;
  log?: (message: string) => void;
  /** Test hook only. */
  faultAt?: SyncFaultPoint;
}

export type EventOutcome =
  | "CONFIRMED"
  | "REJECTED"
  | "AWAITING_CONFIRMATION"
  | "RETRY"
  | "SKIPPED";

export interface SyncSummary {
  processed: number;
  outcomes: Record<string, EventOutcome>;
  confirmed: number;
  pending: number;
  rejected: number;
}

// ---------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------

/** Revert reasons of receiveMedicine / getMedicine and what they mean. */
const REVERT_KINDS: Record<string, FailureKind> = {
  "Medicine expired": "PERMANENT",
  "Wrong distributor": "PERMANENT",
  "Medicine not dispatched": "TEMPORARY",
  "Medicine not found": "TEMPORARY",
  "Distributor not authorized": "ACTION_REQUIRED",
};

export function revertReason(error: unknown): string | undefined {
  if (error instanceof BaseError) {
    const reverted = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError && reverted.reason) {
      return reverted.reason;
    }
  }

  const message = error instanceof Error ? error.message : String(error);
  return Object.keys(REVERT_KINDS).find((reason) => message.includes(reason));
}

export interface ClassifiedError {
  kind: FailureKind;
  reverted: boolean;
  message: string;
}

/**
 * Contract reverts are classified by reason; an unknown revert needs
 * action (it is kept, never rejected automatically). Everything else
 * (RPC, network, timeout) is temporary.
 */
export function classifyError(error: unknown): ClassifiedError {
  const reason = revertReason(error);
  const message =
    error instanceof BaseError
      ? error.shortMessage
      : error instanceof Error
        ? error.message
        : String(error);

  if (reason !== undefined) {
    return { kind: REVERT_KINDS[reason] ?? "ACTION_REQUIRED", reverted: true, message: reason };
  }

  if (error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError)) {
    return { kind: "ACTION_REQUIRED", reverted: true, message };
  }

  return { kind: "TEMPORARY", reverted: false, message };
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

export function medicineId(gtin: string, serialNumber: string): Hash {
  return keccak256(encodeAbiParameters(parseAbiParameters("string, string"), [gtin, serialNumber]));
}

const sameHex = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class EventDecision extends Error {
  constructor(readonly outcome: EventOutcome) {
    super(outcome);
  }
}

// ---------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------

export async function syncPendingEvents(
  store: OfflineStore,
  context: SyncContext,
  options: SyncOptions = {}
): Promise<SyncSummary> {
  const { publicClient, distributor, profile, abi } = context;
  const contractAddress = profile.contractAddress;
  const me = distributor.account.address;
  const confirmations = options.confirmations ?? 1;
  const receiptTimeoutMs = options.receiptTimeoutMs ?? 60_000;
  const readAttempts = options.readAttempts ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 250;
  const logsFromBlock = options.logsFromBlock ?? 0n;
  const log = options.log ?? console.log;

  const events = store.events as SyncEvent[];
  const save = () => store.commit({ events });
  const outcomes: Record<string, EventOutcome> = {};

  /** Retries a read-only call on temporary errors; reverts are not retried. */
  async function read<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await call();
      } catch (error) {
        const classified = classifyError(error);
        const notFound = (error as Error).name?.endsWith("NotFoundError");
        if (classified.reverted || notFound || attempt >= readAttempts) {
          throw error;
        }
        log(`  temporary error (${classified.message}); retry ${attempt}/${readAttempts - 1}`);
        await sleep(retryDelayMs * 2 ** (attempt - 1));
      }
    }
  }

  const fault = (point: SyncFaultPoint) => {
    if (options.faultAt === point) {
      throw new SimulatedSyncCrash(point);
    }
  };

  async function readMedicine(event: SyncEvent) {
    try {
      return await read(() =>
        publicClient.readContract({
          address: contractAddress,
          abi,
          functionName: "getMedicine",
          args: [event.gtin, event.serialNumber],
        })
      );
    } catch (error) {
      if (revertReason(error) === "Medicine not found") {
        return undefined;
      }
      throw error;
    }
  }

  async function findReceiptLog(event: SyncEvent) {
    const args = { medicineId: medicineId(event.gtin, event.serialNumber), distributor: me };
    const [normal, underHold] = await Promise.all([
      read(() =>
        publicClient.getContractEvents({
          address: contractAddress,
          abi,
          eventName: "MedicineReceived",
          args,
          fromBlock: logsFromBlock,
        })
      ),
      read(() =>
        publicClient.getContractEvents({
          address: contractAddress,
          abi,
          eventName: "MedicineReceivedUnderSafetyHold",
          args,
          fromBlock: logsFromBlock,
        })
      ),
    ]);

    return [...normal, ...underHold].find((entry) => !entry.removed);
  }

  async function transactionCounts(from: Address) {
    const [latest, pending] = await Promise.all([
      read(() => publicClient.getTransactionCount({ address: from, blockTag: "latest" })),
      read(() => publicClient.getTransactionCount({ address: from, blockTag: "pending" })),
    ]);
    return { latest, pending };
  }

  async function findReceipt(hash: Hash) {
    try {
      return await read(() => publicClient.getTransactionReceipt({ hash }));
    } catch (error) {
      if ((error as Error).name === "TransactionReceiptNotFoundError") {
        return undefined;
      }
      throw error;
    }
  }

  async function findTransaction(hash: Hash) {
    try {
      return await read(() => publicClient.getTransaction({ hash }));
    } catch (error) {
      if ((error as Error).name === "TransactionNotFoundError") {
        return undefined;
      }
      throw error;
    }
  }

  function settle(event: SyncEvent, outcome: EventOutcome): never {
    outcomes[event.eventId] = outcome;
    throw new EventDecision(outcome);
  }

  async function reject(event: SyncEvent, message: string): Promise<never> {
    event.status = "REJECTED";
    event.lastError = message;
    event.lastErrorKind = "PERMANENT";
    delete event.submission;
    await save();
    log(`  REJECTED: ${message}`);
    return settle(event, "REJECTED");
  }

  async function keep(event: SyncEvent, kind: FailureKind, message: string): Promise<never> {
    // A recorded submission is never discarded here: it is resolved first.
    event.status = event.submission ? "SYNCING" : "PENDING_SYNC";
    event.lastError = message;
    event.lastErrorKind = kind;
    await save();
    log(`  ${kind === "TEMPORARY" ? "Retained for retry" : "Action required"}: ${message}`);
    return settle(event, event.submission ? "AWAITING_CONFIRMATION" : "RETRY");
  }

  async function confirm(
    event: SyncEvent,
    transactionHash: Hash,
    blockNumber: bigint,
    by: "SUBMISSION" | "RECONCILED"
  ): Promise<never> {
    event.status = "CONFIRMED";
    event.transactionHash = transactionHash;
    event.blockNumber = Number(blockNumber);
    event.confirmedAt = new Date().toISOString();
    event.confirmedBy = by;
    delete event.lastError;
    delete event.lastErrorKind;
    delete event.submission;
    await save();
    log(`  CONFIRMED (${by === "SUBMISSION" ? "submitted transaction" : "reconciled from chain"}): ${transactionHash}, block ${blockNumber}`);
    return settle(event, "CONFIRMED");
  }

  /**
   * Decides what happened to a recorded submission.
   *   "pending": it may still be mined; do not send anything.
   *   "mined":   it was mined successfully; the chain state decides.
   *   "void":    it can never be mined; it may be replaced.
   */
  async function resolveSubmission(event: SyncEvent): Promise<"pending" | "mined" | "void"> {
    const submission = event.submission!;

    if (submission.hash) {
      const receipt = await findReceipt(submission.hash as Hash);

      if (receipt) {
        if (receipt.status === "success") {
          return "mined";
        }
        event.lastError = `Earlier receipt transaction ${submission.hash} reverted.`;
        return "void";
      }

      if (await findTransaction(submission.hash as Hash)) {
        return "pending";
      }
    }

    const { latest, pending } = await transactionCounts(getAddress(submission.from));

    if (latest > submission.nonce) {
      // The nonce was used. If it was by this submission, the chain state
      // shows the receipt; otherwise this submission can never be mined.
      return "void";
    }

    if (pending > submission.nonce) {
      // A transaction with this nonce is waiting in the node.
      return "pending";
    }

    // Never broadcast, or dropped: the nonce is free again.
    return "void";
  }

  async function submit(event: SyncEvent): Promise<never> {
    // Simulate first, so a transaction that would revert is never sent.
    try {
      await read(() =>
        publicClient.simulateContract({
          address: contractAddress,
          abi,
          functionName: "receiveMedicine",
          args: [event.gtin, event.serialNumber],
          account: distributor.account,
        })
      );
    } catch (error) {
      const classified = classifyError(error);
      if (classified.kind === "PERMANENT") {
        return reject(event, `receiveMedicine would revert: ${classified.message}`);
      }
      return keep(event, classified.kind, `receiveMedicine would revert: ${classified.message}`);
    }

    // Write-ahead: record the nonce before anything is broadcast.
    const nonce = await read(() =>
      publicClient.getTransactionCount({ address: me, blockTag: "pending" })
    );

    event.status = "SYNCING";
    event.submission = { from: me, nonce, preparedAt: new Date().toISOString() };
    await save();
    fault("after-intent");

    log("  Submitting receipt to blockchain...");

    let hash: Hash;
    try {
      hash = await distributor.writeContract({
        address: contractAddress,
        abi,
        functionName: "receiveMedicine",
        args: [event.gtin, event.serialNumber],
        nonce,
      });
    } catch (error) {
      // It is unknown whether the node accepted it. The recorded nonce
      // resolves that on the next run.
      const classified = classifyError(error);
      return keep(event, classified.kind, `submission failed: ${classified.message}`);
    }

    fault("after-broadcast");
    event.submission = { ...event.submission, hash, submittedAt: new Date().toISOString() };
    await save();
    fault("after-hash");
    log(`  Transaction submitted: ${hash}`);

    try {
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        confirmations,
        timeout: receiptTimeoutMs,
      });

      if (receipt.status !== "success") {
        delete event.submission;
        return keep(event, "TEMPORARY", `receipt transaction ${hash} reverted; state will be re-checked`);
      }
    } catch (error) {
      return keep(event, "TEMPORARY", `waiting for ${hash}: ${classifyError(error).message}`);
    }

    // The chain state, not the transaction receipt, decides.
    return reconcile(event, { submittedHash: hash, allowSubmit: false });
  }

  /**
   * Applies the on-chain state of the medicine to the event. allowSubmit
   * is false once a submission is known to be mined: then a medicine that
   * is not Received is waited for, never submitted again.
   */
  async function reconcile(
    event: SyncEvent,
    { submittedHash, allowSubmit = true }: { submittedHash?: Hash; allowSubmit?: boolean } = {}
  ): Promise<never> {
    const medicine = await readMedicine(event);

    if (!medicine || medicine.status === MedicineStatus.Registered) {
      return keep(event, "TEMPORARY", `medicine is not yet dispatched on-chain (${medicine ? "Registered" : "not registered"})`);
    }

    if (medicine.status === MedicineStatus.Received) {
      if (!sameHex(medicine.dispatchedTo, me)) {
        return reject(event, "Medicine was received by a different distributor.");
      }

      const receiptLog = await findReceiptLog(event);
      if (!receiptLog || receiptLog.blockNumber === null || receiptLog.transactionHash === null) {
        return keep(event, "TEMPORARY", "medicine is Received but its receipt event was not found yet");
      }

      const head = await read(() => publicClient.getBlockNumber());
      if (head - receiptLog.blockNumber + 1n < BigInt(confirmations)) {
        return keep(event, "TEMPORARY", `awaiting ${confirmations} confirmations for ${receiptLog.transactionHash}`);
      }

      const ours =
        submittedHash !== undefined
          ? sameHex(receiptLog.transactionHash, submittedHash)
          : event.submission?.hash !== undefined &&
            sameHex(receiptLog.transactionHash, event.submission.hash);

      return confirm(event, receiptLog.transactionHash, receiptLog.blockNumber, ours ? "SUBMISSION" : "RECONCILED");
    }

    // Dispatched.
    if (!sameHex(medicine.dispatchedTo, me)) {
      return reject(event, "Medicine was not dispatched to this distributor.");
    }

    if (!allowSubmit) {
      return keep(event, "TEMPORARY", "receipt transaction was mined but the medicine is not Received yet; nothing re-sent");
    }

    // Reached only when there is no submission or it can no longer be mined.
    delete event.submission;

    return submit(event);
  }

  async function processEvent(event: SyncEvent): Promise<void> {
    event.attempts = (event.attempts ?? 0) + 1;
    event.lastAttemptAt = new Date().toISOString();

    // The event must belong to this deployment and this distributor.
    if (event.chainId !== profile.chainId) {
      return reject(event, `Event is for chain ${event.chainId}, not ${profile.chainId}.`);
    }
    if (!sameHex(event.contractAddress, contractAddress)) {
      return reject(event, `Event is for contract ${event.contractAddress}, not ${contractAddress}.`);
    }
    if (!sameHex(event.distributor, me)) {
      return reject(event, "Event distributor does not match this distributor.");
    }

    if (event.submission) {
      const state = await resolveSubmission(event);

      if (state === "pending") {
        return keep(event, "TEMPORARY", `transaction with nonce ${event.submission.nonce} is still pending; nothing re-sent`);
      }

      if (state === "mined") {
        return reconcile(event, { allowSubmit: false });
      }

      // Void: it can never be mined. The chain may still show a receipt
      // (made by it before a crash, or by another transaction).
      log(`  Earlier submission (nonce ${event.submission.nonce}) can no longer be mined.`);
      const voidedHash = event.submission.hash as Hash | undefined;
      delete event.submission;
      return reconcile(event, { submittedHash: voidedHash });
    }

    if (event.status === "SYNCING") {
      // Written by an earlier version without a submission record: a
      // transaction may be pending. Never send while one could be.
      const medicine = await readMedicine(event);
      if (medicine?.status !== MedicineStatus.Received) {
        const { latest, pending } = await transactionCounts(me);
        if (pending > latest) {
          return keep(event, "TEMPORARY", "an earlier transaction from this distributor is still pending; nothing re-sent");
        }
      }
    }

    return reconcile(event);
  }

  for (const event of events) {
    if (event.status !== "PENDING_SYNC" && event.status !== "SYNCING") {
      continue;
    }

    log(`\n- ${event.serialNumber} (${event.eventId})`);

    try {
      await processEvent(event);
    } catch (error) {
      if (error instanceof EventDecision) {
        continue;
      }
      if (error instanceof SimulatedSyncCrash) {
        throw error;
      }

      // Unexpected failure (for example the RPC stayed unreachable): keep
      // the event and any submission, record why, and go on.
      const classified = classifyError(error);
      try {
        await keep(event, classified.kind, classified.message);
      } catch (decision) {
        if (!(decision instanceof EventDecision)) {
          throw decision;
        }
      }
    }
  }

  const count = (...statuses: string[]) =>
    events.filter((event) => statuses.includes(event.status)).length;

  return {
    processed: Object.keys(outcomes).length,
    outcomes,
    confirmed: count("CONFIRMED"),
    pending: count("PENDING_SYNC", "SYNCING"),
    rejected: count("REJECTED"),
  };
}
