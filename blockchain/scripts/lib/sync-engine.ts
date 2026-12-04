import {
  BaseError,
  ContractFunctionRevertedError,
  HttpRequestError,
  RpcRequestError,
  encodeAbiParameters,
  getAddress,
  keccak256,
  parseAbiParameters,
  parseEventLogs,
  type Address,
  type Hash,
  type TransactionReceipt,
} from "viem";

import type { MediTraceProfile } from "./config.js";
import type { HardhatViem, MediTraceWallet } from "./connect.js";
import type { OfflineStore, PendingEvent } from "./offline-store.js";
import { redactSecrets, sanitizeError, sanitizedMessage, type SanitizedError } from "./sanitize-error.js";

/**
 * Reliable synchronization of queued offline receipts to the blockchain.
 *
 * Rules:
 *   - Before a receipt transaction is sent, the sending account and the
 *     nonce it will use are saved (status SYNCING). The transaction hash is
 *     saved as soon as the node returns it. After a crash, the next run
 *     uses them to decide whether that transaction was mined, is still
 *     pending, can never be mined, or is unknown to every node.
 *   - A transaction with a new nonce is only sent when the earlier one
 *     provably cannot be mined: a node shows its nonce used. An earlier
 *     transaction that no configured node knows is not known to be lost;
 *     it is only ever replaced by a transaction with the same sender and
 *     nonce, so at most one of the two can be mined. A receipt is
 *     therefore never applied twice.
 *   - The contract is simulated before sending, so a transaction that
 *     would revert is not sent.
 *   - Failures are classified. Only permanent ones (the receipt can never
 *     be applied) reject an event. Temporary ones (RPC errors, timeouts,
 *     medicine not yet dispatched) and ones that need action (distributor
 *     not authorized) keep it queued, and nothing about a pending
 *     submission is discarded.
 *   - The chain is the source of truth: an event is CONFIRMED only when
 *     the medicine is Received by this distributor, the receipt event log
 *     is found with the required confirmations, and the transaction
 *     receipt behind it is verified (it exists, succeeded, called the
 *     configured contract, and contains the receipt event of this medicine
 *     and distributor emitted by that contract). A receipt made outside
 *     this script is reconciled from that log, under the same checks.
 *   - "Not found" from an RPC node is never proof that a transaction was
 *     lost. Every configured node must answer before their common
 *     silence is used, and then only for a same-nonce replacement, after
 *     dropGraceMs. With a single RPC node this is a controlled replacement
 *     strategy, not proof that the original was dropped.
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
  /**
   * First time every configured RPC node answered that it does not know
   * the transaction while its nonce was free. A same-nonce replacement is
   * sent only once dropGraceMs has passed since then.
   */
  missingSince?: string;
  /**
   * Hashes of earlier transactions with this same nonce that this one
   * replaced (they were unknown to every RPC node).
   */
  replacedHashes?: string[];
}

/** Fields the sync engine adds to a PendingEvent (all optional). */
export interface SyncFields {
  submission?: Submission;
  /** Runs that processed the event. */
  attempts?: number;
  /** Retryable failures without a transaction in flight; bounded by maxRetries. */
  retries?: number;
  lastAttemptAt?: string;
  lastErrorKind?: FailureKind;
  /** When the retry limit was reached (status FAILED). */
  failedAt?: string;
  /** When a FAILED event was last put back in the queue. */
  requeuedAt?: string;
  /** The submission record of an event set to FAILED while replacing it. */
  lastSubmission?: Submission;
  confirmedBy?: "SUBMISSION" | "RECONCILED";
}

export type SyncEvent = PendingEvent & SyncFields;

/** Synchronization state of an event, derived from its persisted fields. */
export type SyncState = "PENDING" | "RETRYABLE_FAILURE" | "PERMANENT_FAILURE" | "CONFIRMED";

/**
 * Maps the persisted status (kept compatible with earlier queue files) to
 * the synchronization state:
 *   PENDING_SYNC / SYNCING, no lastErrorKind   -> PENDING
 *   PENDING_SYNC / SYNCING with lastErrorKind  -> RETRYABLE_FAILURE
 *   REJECTED (can never apply), FAILED (retry limit reached) -> PERMANENT_FAILURE
 *   CONFIRMED                                  -> CONFIRMED
 */
export function syncState(event: SyncEvent): SyncState {
  switch (event.status) {
    case "CONFIRMED":
      return "CONFIRMED";
    case "REJECTED":
    case "FAILED":
      return "PERMANENT_FAILURE";
    default:
      return event.lastErrorKind ? "RETRYABLE_FAILURE" : "PENDING";
  }
}

async function mediTraceContract(viem: HardhatViem, address: Address) {
  return viem.getContractAt(CONTRACT_NAME, address);
}

export type MediTraceAbi = Awaited<ReturnType<typeof mediTraceContract>>["abi"];
export type SyncPublicClient = Awaited<ReturnType<HardhatViem["getPublicClient"]>>;

export async function getMediTraceAbi(viem: HardhatViem, address: Address): Promise<MediTraceAbi> {
  return (await mediTraceContract(viem, address)).abi;
}

/**
 * The calls used to locate a submitted transaction. Additional RPC nodes
 * (observers) only need these.
 */
export interface ObserverClient {
  getTransaction(args: { hash: Hash }): Promise<unknown>;
  getTransactionReceipt(args: { hash: Hash }): Promise<TransactionReceipt>;
  getTransactionCount(args: { address: Address; blockTag: "latest" | "pending" }): Promise<number>;
}

export interface SyncContext {
  /**
   * Other RPC nodes of the same chain, asked about submitted transactions
   * so that one node's incomplete mempool view is not taken as evidence. If
   * an observer does not answer, nothing is concluded from absence.
   */
  observers?: readonly ObserverClient[];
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
  /**
   * How long a submitted transaction must stay unknown to every RPC node,
   * with its nonce still free, before a replacement with the same sender
   * and nonce is sent (default 120 s). This never proves the original was
   * dropped; the same nonce makes the two mutually exclusive.
   */
  dropGraceMs?: number;
  /**
   * Retryable failures allowed per event before it is set to FAILED
   * (default 20). Runs that end with a transaction still in flight do not
   * count: such an event is never abandoned while it may still be mined.
   */
  maxRetries?: number;
  /** Put FAILED events back in the queue (retries reset) before syncing. */
  retryFailed?: boolean;
  /** Receives progress messages; they are sanitized first. */
  log?: (message: string) => void;
  /**
   * Called before a read-only RPC call is retried within a run. The error
   * is sanitized: it contains no URLs with credentials, request bodies or
   * tokens, and its cause chain is sanitized too.
   */
  onRetry?: (info: RetryInfo) => void;
  /** Test hook only. */
  faultAt?: SyncFaultPoint;
}

export interface RetryInfo {
  operation: string;
  /** The attempt that failed (1-based). */
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  kind: FailureKind;
  error: SanitizedError;
}

export type EventOutcome =
  | "CONFIRMED"
  | "REJECTED"
  | "FAILED"
  | "AWAITING_CONFIRMATION"
  | "RETRY"
  | "SKIPPED";

export interface SyncSummary {
  processed: number;
  outcomes: Record<string, EventOutcome>;
  confirmed: number;
  pending: number;
  rejected: number;
  /** Events at the retry limit (status FAILED). */
  failed: number;
  /** FAILED events put back in the queue by retryFailed. */
  requeued: number;
}

export const DEFAULT_MAX_RETRIES = 20;
export const DEFAULT_DROP_GRACE_MS = 120_000;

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

/** HTTP statuses that retrying will not fix: the RPC endpoint or its credentials are wrong. */
const NON_TRANSIENT_HTTP = new Set([400, 401, 403, 404, 405]);

/** JSON-RPC codes that retrying will not fix (method missing or disabled, bad request). */
const NON_TRANSIENT_RPC = new Set([-32600, -32601, -32602, -32004, -32006]);

function nonTransientRpcFailure(error: unknown): boolean {
  if (!(error instanceof BaseError)) {
    return false;
  }
  const failure = error.walk(
    (cause) => cause instanceof HttpRequestError || cause instanceof RpcRequestError
  );
  if (failure instanceof HttpRequestError) {
    return failure.status !== undefined && NON_TRANSIENT_HTTP.has(failure.status);
  }
  if (failure instanceof RpcRequestError) {
    return (
      NON_TRANSIENT_RPC.has(failure.code) ||
      (failure.status !== undefined && NON_TRANSIENT_HTTP.has(failure.status))
    );
  }
  return false;
}

/**
 * Contract reverts are classified by reason; an unknown revert needs
 * action (it is kept, never rejected automatically). RPC failures that
 * retrying cannot fix (authentication, missing or disabled method, bad
 * request) need action too: the receipt itself may still be valid, so they
 * never reject it. Everything else (network, timeout, server errors) is
 * temporary. The message is sanitized.
 */
export function classifyError(error: unknown): ClassifiedError {
  const reason = revertReason(error);
  const message = sanitizedMessage(error);

  if (reason !== undefined) {
    return { kind: REVERT_KINDS[reason] ?? "ACTION_REQUIRED", reverted: true, message: reason };
  }

  if (error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionRevertedError)) {
    return { kind: "ACTION_REQUIRED", reverted: true, message };
  }

  if (nonTransientRpcFailure(error)) {
    return { kind: "ACTION_REQUIRED", reverted: false, message };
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
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const dropGraceMs = options.dropGraceMs ?? DEFAULT_DROP_GRACE_MS;
  const observers = context.observers ?? [];
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 1) {
    throw new RangeError(`maxRetries must be a positive integer, got ${maxRetries}`);
  }
  const output = options.log ?? console.log;
  const log = (message: string) => output(redactSecrets(message));

  const events = store.events as SyncEvent[];
  const save = () => store.commit({ events });
  const outcomes: Record<string, EventOutcome> = {};

  /**
   * Retries a read-only call on temporary errors. Reverts, "not found"
   * answers and failures that need action are not retried.
   */
  async function read<T>(call: () => Promise<T>, operation = "rpc read"): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await call();
      } catch (error) {
        const classified = classifyError(error);
        const notFound = (error as Error).name?.endsWith("NotFoundError");
        if (classified.kind !== "TEMPORARY" || classified.reverted || notFound || attempt >= readAttempts) {
          throw error;
        }
        const delayMs = retryDelayMs * 2 ** (attempt - 1);
        options.onRetry?.({
          operation,
          attempt,
          maxAttempts: readAttempts,
          delayMs,
          kind: classified.kind,
          error: sanitizeError(error),
        });
        log(`  temporary error (${classified.message}); retry ${attempt}/${readAttempts - 1}`);
        await sleep(delayMs);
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
      return await read(
        () =>
          publicClient.readContract({
            address: contractAddress,
            abi,
            functionName: "getMedicine",
            args: [event.gtin, event.serialNumber],
          }),
        "getMedicine"
      );
    } catch (error) {
      if (revertReason(error) === "Medicine not found") {
        return undefined;
      }
      throw error;
    }
  }

  const expectedMedicineId = (event: SyncEvent) => medicineId(event.gtin, event.serialNumber);

  /**
   * True if a decoded receipt event log was emitted by the configured
   * contract and names this medicine and this distributor.
   */
  function matchesReceipt(
    entry: { address: string; args: { medicineId?: string; distributor?: string } },
    event: SyncEvent
  ): boolean {
    return (
      sameHex(entry.address, contractAddress) &&
      entry.args.medicineId !== undefined &&
      sameHex(entry.args.medicineId, expectedMedicineId(event)) &&
      entry.args.distributor !== undefined &&
      sameHex(entry.args.distributor, me)
    );
  }

  /**
   * The receipt event log of this medicine and distributor. The node's
   * filtering is not trusted: address and arguments are checked again, and
   * logs that do not match are counted.
   */
  async function findReceiptLog(event: SyncEvent) {
    const args = { medicineId: expectedMedicineId(event), distributor: me };
    const [normal, underHold] = await Promise.all([
      read(
        () =>
          publicClient.getContractEvents({
            address: contractAddress,
            abi,
            eventName: "MedicineReceived",
            args,
            fromBlock: logsFromBlock,
          }),
        "getContractEvents"
      ),
      read(
        () =>
          publicClient.getContractEvents({
            address: contractAddress,
            abi,
            eventName: "MedicineReceivedUnderSafetyHold",
            args,
            fromBlock: logsFromBlock,
          }),
        "getContractEvents"
      ),
    ]);

    const live = [...normal, ...underHold].filter((entry) => !entry.removed);
    const matching = live.filter((entry) => matchesReceipt(entry, event));
    return { log: matching[0], mismatched: live.length - matching.length };
  }

  type ReceiptCheck =
    | { ok: true; blockNumber: bigint }
    | { ok: false; missing: boolean; reason: string };

  /**
   * Verifies the transaction receipt behind a confirmation: it exists, it
   * is the receipt of hash, it succeeded, it was a call to the configured
   * contract, and it contains the receipt event (MedicineReceived or
   * MedicineReceivedUnderSafetyHold) of this medicine and distributor,
   * emitted by that contract.
   */
  function checkReceipt(receipt: TransactionReceipt | undefined, hash: Hash, event: SyncEvent): ReceiptCheck {
    if (!receipt) {
      return { ok: false, missing: true, reason: `the receipt of ${hash} is not available yet` };
    }
    if (!sameHex(receipt.transactionHash, hash)) {
      return { ok: false, missing: false, reason: `the RPC node returned the receipt of ${receipt.transactionHash} for ${hash}` };
    }
    if (receipt.status !== "success") {
      return { ok: false, missing: false, reason: `transaction ${hash} reverted` };
    }
    if (!receipt.to || !sameHex(receipt.to, contractAddress) || receipt.contractAddress) {
      return { ok: false, missing: false, reason: `transaction ${hash} was not a call to the MediTrace contract ${contractAddress}` };
    }

    const receiptEvents = parseEventLogs({
      abi,
      eventName: ["MedicineReceived", "MedicineReceivedUnderSafetyHold"],
      logs: receipt.logs,
    });
    if (!receiptEvents.some((entry) => matchesReceipt(entry, event))) {
      return {
        ok: false,
        missing: false,
        reason: `transaction ${hash} did not emit the receipt event for this medicine and distributor`,
      };
    }

    return { ok: true, blockNumber: receipt.blockNumber };
  }

  const nodeName = (index: number) => (index === 0 ? "primary RPC" : `observer RPC ${index}`);

  /**
   * Runs call on the primary node, whose failures propagate, and on every
   * observer. An unreachable observer is skipped and logged; complete is
   * false then, because its silence is no evidence of anything.
   */
  async function onNodes<T>(
    operation: string,
    call: (node: ObserverClient) => Promise<T>
  ): Promise<{ results: T[]; complete: boolean }> {
    const nodes: readonly ObserverClient[] = [publicClient, ...observers];
    const results: T[] = [];
    let complete = true;
    for (const [index, node] of nodes.entries()) {
      try {
        results.push(await read(() => call(node), `${operation} (${nodeName(index)})`));
      } catch (error) {
        if (index === 0) {
          throw error;
        }
        complete = false;
        log(`  ${nodeName(index)} unavailable for ${operation}: ${classifyError(error).message}`);
      }
    }
    return { results, complete };
  }

  const unlessNotFound =
    (name: string) =>
    (error: unknown): undefined => {
      if ((error as Error).name === name) {
        return undefined;
      }
      throw error;
    };

  /** Highest latest and pending transaction counts reported by any node. */
  async function nonceCounts(from: Address) {
    const { results, complete } = await onNodes("getTransactionCount", async (node) => ({
      latest: await node.getTransactionCount({ address: from, blockTag: "latest" }),
      pending: await node.getTransactionCount({ address: from, blockTag: "pending" }),
    }));
    return {
      latest: Math.max(...results.map((count) => count.latest)),
      pending: Math.max(...results.map((count) => count.pending)),
      complete,
    };
  }

  /** The receipt of hash from the first node that has it. */
  async function findReceipt(hash: Hash) {
    const { results, complete } = await onNodes("getTransactionReceipt", (node) =>
      node.getTransactionReceipt({ hash }).catch(unlessNotFound("TransactionReceiptNotFoundError"))
    );
    return { receipt: results.find((receipt) => receipt !== undefined), complete };
  }

  /** Whether any node knows the transaction (mined or in its mempool). */
  async function transactionKnown(hash: Hash) {
    const { results, complete } = await onNodes("getTransaction", (node) =>
      node.getTransaction({ hash }).catch(unlessNotFound("TransactionNotFoundError"))
    );
    return { known: results.some((transaction) => transaction !== undefined), complete };
  }

  function settle(event: SyncEvent, outcome: EventOutcome): never {
    outcomes[event.eventId] = outcome;
    throw new EventDecision(outcome);
  }

  async function reject(event: SyncEvent, message: string): Promise<never> {
    event.status = "REJECTED";
    event.lastError = redactSecrets(message);
    event.lastErrorKind = "PERMANENT";
    delete event.submission;
    await save();
    log(`  REJECTED: ${message}`);
    return settle(event, "REJECTED");
  }

  async function keep(event: SyncEvent, kind: FailureKind, message: string): Promise<never> {
    event.lastError = redactSecrets(message);
    event.lastErrorKind = kind;

    // A recorded submission is never discarded here, and the event is
    // never given up while a transaction may still be mined: it is
    // resolved first.
    if (event.submission) {
      event.status = "SYNCING";
      await save();
      log(`  ${kind === "TEMPORARY" ? "Retained for retry" : "Action required"}: ${message}`);
      return settle(event, "AWAITING_CONFIRMATION");
    }

    event.retries = (event.retries ?? 0) + 1;

    if (event.retries >= maxRetries) {
      event.status = "FAILED";
      event.failedAt = new Date().toISOString();
      await save();
      log(`  FAILED: retry limit reached (${event.retries}/${maxRetries}); last error (${kind}): ${message}`);
      return settle(event, "FAILED");
    }

    event.status = "PENDING_SYNC";
    await save();
    log(`  ${kind === "TEMPORARY" ? "Retained for retry" : "Action required"} (${event.retries}/${maxRetries}): ${message}`);
    return settle(event, "RETRY");
  }

  /**
   * Counts one attempt to replace a submission that every node agrees can
   * no longer be mined. At the retry limit the event is set to FAILED
   * instead of sending again; the submission is kept as lastSubmission.
   */
  async function countReplacement(event: SyncEvent): Promise<void> {
    event.retries = (event.retries ?? 0) + 1;
    if (event.retries < maxRetries) {
      return;
    }
    event.status = "FAILED";
    event.failedAt = new Date().toISOString();
    event.lastError = "retry limit reached while replacing a transaction that no RPC node knows; nothing re-sent";
    event.lastErrorKind = "ACTION_REQUIRED";
    if (event.submission) {
      event.lastSubmission = event.submission;
      delete event.submission;
    }
    await save();
    log(`  FAILED: retry limit reached (${event.retries}/${maxRetries}) while replacing a submission; nothing re-sent`);
    return settle(event, "FAILED");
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
    delete event.failedAt;
    delete event.submission;
    await save();
    log(`  CONFIRMED (${by === "SUBMISSION" ? "submitted transaction" : "reconciled from chain"}): ${transactionHash}, block ${blockNumber}`);
    return settle(event, "CONFIRMED");
  }

  type Resolution =
    | { state: "pending"; reason: string }
    | { state: "mined"; reason: string }
    | { state: "void"; reason: string }
    | { state: "replaceable"; reason: string };

  /**
   * Decides what happened to a recorded submission, asking every node.
   *   "pending": it may still be mined; do not send anything.
   *   "mined":   it was mined as a verified receipt; the chain state decides.
   *   "void":    proven: its nonce was used, so it can never be mined (or
   *              never become the receipt). A new transaction may take any
   *              free nonce.
   *   "replaceable": every configured node answered, none knows it and
   *              its nonce is free (for a recorded hash, for dropGraceMs).
   *              It is not known to be lost: it may only be replaced by a
   *              transaction with the same sender and nonce, so at most one
   *              of the two can ever be mined.
   */
  async function resolveSubmission(event: SyncEvent): Promise<Resolution> {
    const submission = event.submission!;
    const pendingReason = `transaction with nonce ${submission.nonce} is still pending; nothing re-sent`;
    // False when an observer did not answer one of the queries below.
    let complete = true;

    if (submission.hash) {
      const hash = submission.hash as Hash;
      const found = await findReceipt(hash);
      complete &&= found.complete;

      if (found.receipt) {
        delete submission.missingSince;
        const check = checkReceipt(found.receipt, hash, event);
        if (check.ok) {
          return { state: "mined", reason: `${hash} was mined` };
        }
        // Mined but not as this receipt: its nonce is used, so it can
        // never become one. The chain state decides what follows.
        return { state: "void", reason: check.reason };
      }

      const known = await transactionKnown(hash);
      complete &&= known.complete;
      if (known.known) {
        delete submission.missingSince;
        return { state: "pending", reason: pendingReason };
      }
    }

    const counts = await nonceCounts(getAddress(submission.from));
    complete &&= counts.complete;

    if (counts.latest > submission.nonce) {
      // Positive evidence from at least one node: the nonce was used. If
      // it was by this submission, the chain state shows the receipt;
      // otherwise this submission can never be mined.
      delete submission.missingSince;
      return { state: "void", reason: `nonce ${submission.nonce} was used` };
    }

    if (counts.pending > submission.nonce) {
      // A transaction with this nonce is waiting in a node.
      delete submission.missingSince;
      return { state: "pending", reason: pendingReason };
    }

    // From here on the only evidence is absence: no node that answered
    // knows the transaction or shows its nonce in use. An observer that did
    // not answer may know it, so nothing is concluded until all answer.
    if (!complete) {
      return {
        state: "pending",
        reason: `not every configured RPC node answered; nothing is concluded about the transaction with nonce ${submission.nonce}; nothing re-sent`,
      };
    }

    if (submission.hash) {
      // Every node agrees, but that may still be an incomplete mempool
      // view (with one RPC node, it is that node's view only). A same-nonce
      // replacement is allowed only after it stayed unknown for dropGraceMs.
      const now = Date.now();
      submission.missingSince ??= new Date(now).toISOString();
      const missingFor = now - Date.parse(submission.missingSince);
      if (missingFor < dropGraceMs) {
        return {
          state: "pending",
          reason: `transaction ${submission.hash} is unknown to every configured RPC node since ${submission.missingSince}; a same-nonce replacement is allowed only after ${dropGraceMs} ms; nothing re-sent`,
        };
      }
      return {
        state: "replaceable",
        reason: `transaction ${submission.hash} has been unknown to every configured RPC node for ${missingFor} ms`,
      };
    }

    // No hash was recorded: the process stopped before saving it, or the
    // node's answer to the broadcast was lost (an uncertain submission). It
    // may still exist somewhere, so it is only ever replaced with the same
    // nonce: at most one of the two can be mined.
    return { state: "replaceable", reason: `nonce ${submission.nonce} is free and no transaction hash was recorded` };
  }

  /**
   * Sends the receipt transaction. replacing is a "replaceable" submission
   * (unknown to every configured node, nonce free, not known to be lost):
   * the new transaction must then use the same sender and nonce, and the
   * record is kept until it is replaced, so nothing is lost if this run
   * stops early. Each replacement attempt counts toward maxRetries.
   */
  async function submit(event: SyncEvent, replacing?: Submission): Promise<never> {
    if (replacing) {
      await countReplacement(event);
    }

    // Simulate first, so a transaction that would revert is never sent.
    try {
      await read(
        () =>
          publicClient.simulateContract({
            address: contractAddress,
            abi,
            functionName: "receiveMedicine",
            args: [event.gtin, event.serialNumber],
            account: distributor.account,
          }),
        "simulateContract"
      );
    } catch (error) {
      const classified = classifyError(error);
      if (classified.kind === "PERMANENT") {
        return reject(event, `receiveMedicine would revert: ${classified.message}`);
      }
      return keep(event, classified.kind, `receiveMedicine would revert: ${classified.message}`);
    }

    // Write-ahead: record the nonce before anything is broadcast.
    const nonce = await read(
      () => publicClient.getTransactionCount({ address: me, blockTag: "pending" }),
      "getTransactionCount"
    );

    if (replacing && (nonce !== replacing.nonce || !sameHex(replacing.from, me))) {
      // A different nonce would let the earlier transaction and this one
      // both be mined; the record is kept and nothing is sent.
      return keep(
        event,
        "ACTION_REQUIRED",
        `the transaction to replace used nonce ${replacing.nonce} of ${replacing.from}, but the next nonce of ${me} is ${nonce}; nothing re-sent`
      );
    }

    const replacedHashes = replacing
      ? [...(replacing.replacedHashes ?? []), ...(replacing.hash ? [replacing.hash] : [])]
      : [];

    event.status = "SYNCING";
    event.submission = {
      from: me,
      nonce,
      preparedAt: new Date().toISOString(),
      ...(replacedHashes.length > 0 ? { replacedHashes } : {}),
    };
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
    return reconcile(event, { ownHashes: [hash], allowSubmit: false });
  }

  /**
   * Applies the on-chain state of the medicine to the event. allowSubmit
   * is false once a submission is known to be mined: then a medicine that
   * is not Received is waited for, never submitted again. replace is true
   * when event.submission is "replaceable": it is kept only if a
   * replacement with the same sender and nonce is sent.
   */
  async function reconcile(
    event: SyncEvent,
    {
      ownHashes = [],
      allowSubmit = true,
      replace = false,
    }: { ownHashes?: string[]; allowSubmit?: boolean; replace?: boolean } = {}
  ): Promise<never> {
    const medicine = await readMedicine(event);
    const pinned = replace ? event.submission : undefined;
    const sendsReplacement =
      allowSubmit &&
      medicine?.status === MedicineStatus.Dispatched &&
      sameHex(medicine.dispatchedTo, me);
    if (pinned && !sendsReplacement) {
      // No transaction will be sent, so the record has no use left.
      delete event.submission;
    }

    if (!medicine || medicine.status === MedicineStatus.Registered) {
      return keep(event, "TEMPORARY", `medicine is not yet dispatched on-chain (${medicine ? "Registered" : "not registered"})`);
    }

    if (medicine.status === MedicineStatus.Received) {
      if (!sameHex(medicine.dispatchedTo, me)) {
        return reject(event, "Medicine was received by a different distributor.");
      }

      const { log: receiptLog, mismatched } = await findReceiptLog(event);
      if (!receiptLog || receiptLog.blockNumber === null || receiptLog.transactionHash === null) {
        if (mismatched > 0) {
          return keep(
            event,
            "ACTION_REQUIRED",
            `the RPC node returned ${mismatched} receipt event(s) that do not match this medicine, distributor and contract; not confirmed`
          );
        }
        return keep(event, "TEMPORARY", "medicine is Received but its receipt event was not found yet");
      }

      const head = await read(() => publicClient.getBlockNumber(), "getBlockNumber");
      if (head - receiptLog.blockNumber + 1n < BigInt(confirmations)) {
        return keep(event, "TEMPORARY", `awaiting ${confirmations} confirmations for ${receiptLog.transactionHash}`);
      }

      // The transaction receipt behind the event log must confirm it.
      const check = checkReceipt((await findReceipt(receiptLog.transactionHash)).receipt, receiptLog.transactionHash, event);
      if (!check.ok) {
        return keep(event, check.missing ? "TEMPORARY" : "ACTION_REQUIRED", `receipt not confirmed: ${check.reason}`);
      }
      if (check.blockNumber !== receiptLog.blockNumber) {
        return keep(
          event,
          "TEMPORARY",
          `receipt block ${check.blockNumber} differs from event log block ${receiptLog.blockNumber} (chain reorganization?); not confirmed`
        );
      }

      const candidates = [
        ...ownHashes,
        ...(event.submission?.hash ? [event.submission.hash] : []),
        ...(event.submission?.replacedHashes ?? []),
      ];
      const ours = candidates.some((hash) => sameHex(receiptLog.transactionHash, hash));

      return confirm(event, receiptLog.transactionHash, receiptLog.blockNumber, ours ? "SUBMISSION" : "RECONCILED");
    }

    // Dispatched.
    if (!sameHex(medicine.dispatchedTo, me)) {
      return reject(event, "Medicine was not dispatched to this distributor.");
    }

    if (!allowSubmit) {
      return keep(event, "TEMPORARY", "receipt transaction was mined but the medicine is not Received yet; nothing re-sent");
    }

    if (pinned) {
      return submit(event, pinned);
    }

    // Reached only when there is no submission or its nonce was used.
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
      const resolution = await resolveSubmission(event);

      if (resolution.state === "pending") {
        return keep(event, "TEMPORARY", resolution.reason);
      }

      if (resolution.state === "mined") {
        return reconcile(event, { allowSubmit: false });
      }

      if (resolution.state === "replaceable") {
        // Not known to be lost. Kept: only a transaction with the same
        // sender and nonce may replace it.
        log(`  Earlier submission (nonce ${event.submission.nonce}) is unknown to every configured RPC node (${resolution.reason}); only a same-nonce replacement is allowed`);
        return reconcile(event, { replace: true });
      }

      // Void: it can never be mined. The chain may still show a receipt
      // (made by it before a crash, or by another transaction).
      log(`  Earlier submission (nonce ${event.submission.nonce}) can no longer be mined: ${resolution.reason}`);

      const ownHashes = [
        ...(event.submission.hash ? [event.submission.hash] : []),
        ...(event.submission.replacedHashes ?? []),
      ];
      delete event.submission;
      return reconcile(event, { ownHashes });
    }

    if (event.status === "SYNCING") {
      // Written by an earlier version without a submission record: a
      // transaction may be pending. Never send while one could be.
      const medicine = await readMedicine(event);
      if (medicine?.status !== MedicineStatus.Received) {
        const { latest, pending, complete } = await nonceCounts(me);
        if (pending > latest) {
          return keep(event, "TEMPORARY", "an earlier transaction from this distributor is still pending; nothing re-sent");
        }
        if (!complete) {
          return keep(event, "TEMPORARY", "not every configured RPC node answered; an earlier transaction may be pending; nothing re-sent");
        }
      }
    }

    return reconcile(event);
  }

  let requeued = 0;
  if (options.retryFailed) {
    for (const event of events) {
      if (event.status === "FAILED") {
        event.status = "PENDING_SYNC";
        event.retries = 0;
        event.requeuedAt = new Date().toISOString();
        delete event.failedAt;
        requeued += 1;
      }
    }
    if (requeued > 0) {
      await save();
      log(`Requeued ${requeued} FAILED event(s).`);
    }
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
    failed: count("FAILED"),
    requeued,
  };
}
