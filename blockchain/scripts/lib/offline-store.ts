import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import { isAddress, keccak256, toBytes, type Address, type Hex } from "viem";

/**
 * Crash-safe local persistence for the offline authorization workflow.
 *
 * The offline distributor keeps two files in its data directory:
 *   used-nonces.json     accepted authorization nonces (replay protection)
 *   pending-events.json  receipt events waiting for blockchain sync
 *
 * Guarantees:
 *   - Exclusive access: every read-modify-write runs under one lock file,
 *     so concurrent scripts cannot lose each other's updates.
 *   - Atomic, durable writes: each file is written to a unique temporary
 *     file, fsynced, renamed over the original, and the directory fsynced.
 *   - Atomic multi-file commits: a commit is first written to a journal.
 *     If the process stops while applying it, the next access completes
 *     it (roll forward), so a nonce is never stored without its receipt.
 *   - Malformed files are never overwritten or reset: access stops with
 *     an OfflineStoreCorruptError and the file is left as it is.
 */

export interface UsedNonce {
  manufacturer: string;
  nonce: string;
  serialNumber: string;
  acceptedAt: string;
}

/**
 * Persisted event status. See OFFLINE_SYNC.md for how these map to the
 * synchronization states (pending, retryable failure, permanent failure,
 * confirmed).
 *   PENDING_SYNC  waiting for synchronization (lastErrorKind set after a
 *                 retryable failure)
 *   SYNCING       a receipt transaction may be in flight (has a submission)
 *   CONFIRMED     the receipt is verified on-chain
 *   REJECTED      permanent failure: the receipt can never be applied
 *   FAILED        the retry limit was reached; kept until it is requeued
 */
export type PendingEventStatus =
  | "PENDING_SYNC"
  | "SYNCING"
  | "CONFIRMED"
  | "REJECTED"
  | "FAILED";

export interface PendingEvent {
  eventId: string;
  eventType: string;
  gtin: string;
  serialNumber: string;
  batchNumber: string;
  manufacturer: string;
  distributor: string;
  nonce: string;
  /**
   * When this device recorded the receipt (the authorization's acceptance
   * time). It is not the on-chain receivedAt, which is the block time of
   * the receipt transaction made at synchronization. See OFFLINE_SYNC.md.
   */
  receiptTimestamp: string;
  chainId: number;
  contractAddress: string;
  status: PendingEventStatus;
  createdAt: string;
  transactionHash?: string;
  blockNumber?: number;
  confirmedAt?: string;
  lastError?: string;
}

export const NONCES_FILE = "used-nonces.json";
export const EVENTS_FILE = "pending-events.json";
export const JOURNAL_FILE = "offline-store.journal.json";
export const LOCK_FILE = "offline-store.lock";

const STORE_FILES = [NONCES_FILE, EVENTS_FILE] as const;
type StoreFile = (typeof STORE_FILES)[number];

const STATUSES: readonly string[] = [
  "PENDING_SYNC",
  "SYNCING",
  "CONFIRMED",
  "REJECTED",
  "FAILED",
];

export class OfflineStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OfflineStoreError";
  }
}

export class OfflineStoreCorruptError extends OfflineStoreError {
  constructor(readonly path: string, reason: string) {
    super(
      `Offline store file ${path} is malformed: ${reason}. ` +
        `It has been left unchanged; inspect or restore it before retrying.`
    );
    this.name = "OfflineStoreCorruptError";
  }
}

export class OfflineStoreLockedError extends OfflineStoreError {
  constructor(readonly path: string, holder: string) {
    super(
      `Offline store is locked by another process (${holder}). ` +
        `Wait for it to finish. If no MediTrace script is running, remove ${path}.`
    );
    this.name = "OfflineStoreLockedError";
  }
}

/** Receipt event identifier: one receipt per manufacturer + nonce. */
export function receiptEventId(manufacturer: string, nonce: bigint | string): Hex {
  return keccak256(
    toBytes(`${manufacturer.toLowerCase()}:${nonce}:RECEIVED`)
  );
}

export function nonceKey(manufacturer: string, nonce: bigint | string): string {
  return `${manufacturer.toLowerCase()}:${nonce}`;
}

export interface ReceiptInput {
  gtin: string;
  serialNumber: string;
  batchNumber: string;
  manufacturer: Address;
  distributor: Address;
  nonce: bigint;
  chainId: number;
  contractAddress: Address;
  /** When the distributor accepted the authorization. */
  receiptTimestamp: string;
}

/** The PENDING_SYNC receipt event for an accepted authorization. */
export function buildReceiptEvent(input: ReceiptInput): PendingEvent {
  return {
    eventId: receiptEventId(input.manufacturer, input.nonce),
    eventType: "MEDICINE_RECEIVED",
    gtin: input.gtin,
    serialNumber: input.serialNumber,
    batchNumber: input.batchNumber,
    manufacturer: input.manufacturer,
    distributor: input.distributor,
    nonce: input.nonce.toString(),
    receiptTimestamp: input.receiptTimestamp,
    chainId: input.chainId,
    contractAddress: input.contractAddress,
    status: "PENDING_SYNC",
    createdAt: new Date().toISOString(),
  };
}

/** True if an existing event records the same receipt as input. */
export function isSameReceipt(event: PendingEvent, input: ReceiptInput): boolean {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  return (
    event.eventType === "MEDICINE_RECEIVED" &&
    event.gtin === input.gtin &&
    event.serialNumber === input.serialNumber &&
    event.batchNumber === input.batchNumber &&
    same(event.manufacturer, input.manufacturer) &&
    same(event.distributor, input.distributor) &&
    event.nonce === input.nonce.toString() &&
    event.chainId === input.chainId &&
    same(event.contractAddress, input.contractAddress)
  );
}

// ---------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------

type Json = Record<string, unknown>;

function fail(path: string, reason: string): never {
  throw new OfflineStoreCorruptError(path, reason);
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkString(path: string, at: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    fail(path, `${at} must be a non-empty string`);
  }
  return value;
}

function checkAddress(path: string, at: string, value: unknown): string {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) {
    fail(path, `${at} must be an address`);
  }
  return value;
}

function checkTimestamp(path: string, at: string, value: unknown): string {
  const text = checkString(path, at, value);
  if (Number.isNaN(Date.parse(text))) {
    fail(path, `${at} must be an ISO timestamp`);
  }
  return text;
}

function checkNonce(path: string, at: string, value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    fail(path, `${at} must be a non-negative decimal string`);
  }
  return value;
}

function parseArray(path: string, content: string): unknown[] {
  let parsed: unknown;

  try {
    parsed = JSON.parse(content);
  } catch (error) {
    fail(path, `invalid JSON (${error instanceof Error ? error.message : error})`);
  }

  if (!Array.isArray(parsed)) {
    fail(path, "expected a JSON array");
  }

  return parsed;
}

export function parseUsedNonces(path: string, content: string): UsedNonce[] {
  const seen = new Set<string>();

  return parseArray(path, content).map((entry, index) => {
    const at = `entry ${index}`;

    if (!isObject(entry)) {
      fail(path, `${at} must be an object`);
    }

    const record = {
      ...entry,
      manufacturer: checkAddress(path, `${at}.manufacturer`, entry.manufacturer),
      nonce: checkNonce(path, `${at}.nonce`, entry.nonce),
      serialNumber: checkString(path, `${at}.serialNumber`, entry.serialNumber),
      acceptedAt: checkTimestamp(path, `${at}.acceptedAt`, entry.acceptedAt),
    };

    const key = nonceKey(record.manufacturer, record.nonce);
    if (seen.has(key)) {
      fail(path, `${at} repeats nonce ${key}`);
    }
    seen.add(key);

    return record;
  });
}

export function parsePendingEvents(path: string, content: string): PendingEvent[] {
  const seen = new Set<string>();

  return parseArray(path, content).map((entry, index) => {
    const at = `entry ${index}`;

    if (!isObject(entry)) {
      fail(path, `${at} must be an object`);
    }

    if (typeof entry.eventId !== "string" || !/^0x[0-9a-f]{64}$/i.test(entry.eventId)) {
      fail(path, `${at}.eventId must be a 32-byte hex string`);
    }

    if (typeof entry.status !== "string" || !STATUSES.includes(entry.status)) {
      fail(path, `${at}.status must be one of ${STATUSES.join(", ")}`);
    }

    if (
      typeof entry.chainId !== "number" ||
      !Number.isSafeInteger(entry.chainId) ||
      entry.chainId < 1
    ) {
      fail(path, `${at}.chainId must be a positive integer`);
    }

    const event = {
      ...entry,
      eventId: entry.eventId,
      eventType: checkString(path, `${at}.eventType`, entry.eventType),
      gtin: checkString(path, `${at}.gtin`, entry.gtin),
      serialNumber: checkString(path, `${at}.serialNumber`, entry.serialNumber),
      batchNumber: checkString(path, `${at}.batchNumber`, entry.batchNumber),
      manufacturer: checkAddress(path, `${at}.manufacturer`, entry.manufacturer),
      distributor: checkAddress(path, `${at}.distributor`, entry.distributor),
      nonce: checkNonce(path, `${at}.nonce`, entry.nonce),
      receiptTimestamp: checkTimestamp(path, `${at}.receiptTimestamp`, entry.receiptTimestamp),
      chainId: entry.chainId,
      contractAddress: checkAddress(path, `${at}.contractAddress`, entry.contractAddress),
      status: entry.status as PendingEventStatus,
      createdAt: checkTimestamp(path, `${at}.createdAt`, entry.createdAt),
    };

    if (
      entry.retries !== undefined &&
      (typeof entry.retries !== "number" || !Number.isSafeInteger(entry.retries) || entry.retries < 0)
    ) {
      fail(path, `${at}.retries must be a non-negative integer`);
    }

    // The submission record decides whether a transaction may be sent
    // again, so it must be well formed when present.
    if (entry.submission !== undefined) {
      const submission = entry.submission;
      if (!isObject(submission)) {
        fail(path, `${at}.submission must be an object`);
      }
      checkAddress(path, `${at}.submission.from`, submission.from);
      if (
        typeof submission.nonce !== "number" ||
        !Number.isSafeInteger(submission.nonce) ||
        submission.nonce < 0
      ) {
        fail(path, `${at}.submission.nonce must be a non-negative integer`);
      }
      if (
        submission.hash !== undefined &&
        (typeof submission.hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(submission.hash))
      ) {
        fail(path, `${at}.submission.hash must be a 32-byte hex string`);
      }
      if (
        submission.missingSince !== undefined &&
        (typeof submission.missingSince !== "string" || Number.isNaN(Date.parse(submission.missingSince)))
      ) {
        fail(path, `${at}.submission.missingSince must be a timestamp`);
      }
      if (
        submission.replacedHashes !== undefined &&
        (!Array.isArray(submission.replacedHashes) ||
          !submission.replacedHashes.every((hash) => typeof hash === "string" && /^0x[0-9a-f]{64}$/i.test(hash)))
      ) {
        fail(path, `${at}.submission.replacedHashes must be 32-byte hex strings`);
      }
      if (event.status !== "SYNCING") {
        fail(path, `${at} has a submission but status ${event.status} (expected SYNCING)`);
      }
    }

    const id = event.eventId.toLowerCase();
    if (seen.has(id)) {
      fail(path, `${at} repeats eventId ${event.eventId}`);
    }
    seen.add(id);

    return event;
  });
}

const PARSERS: Record<StoreFile, (path: string, content: string) => unknown[]> = {
  [NONCES_FILE]: parseUsedNonces,
  [EVENTS_FILE]: parsePendingEvents,
};

// ---------------------------------------------------------------------
// Durable file operations
// ---------------------------------------------------------------------

async function syncDirectory(directory: string): Promise<void> {
  // Directory fsync makes the rename durable. Not supported on Windows.
  if (process.platform === "win32") {
    return;
  }

  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Writes a file atomically and durably (temp file, fsync, rename). */
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx");

  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }

  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }

  await syncDirectory(dirname(path));
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** Removes temporary files left by writes that were interrupted. */
async function removeInterruptedWrites(directory: string): Promise<void> {
  const prefixes = [...STORE_FILES, JOURNAL_FILE].map((file) => `${file}.`);

  for (const entry of await readdir(directory)) {
    if (entry.endsWith(".tmp") && prefixes.some((prefix) => entry.startsWith(prefix))) {
      await rm(join(directory, entry), { force: true });
    }
  }
}

// ---------------------------------------------------------------------
// Lock
// ---------------------------------------------------------------------

interface LockOwner {
  pid: number;
  host: string;
  token: string;
  createdAt: string;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A lock is stale if its owner on this host has exited. */
async function lockIsStale(path: string): Promise<{ stale: boolean; holder: string }> {
  const content = await readIfExists(path);

  if (content === undefined) {
    return { stale: false, holder: "released" };
  }

  let owner: Partial<LockOwner> = {};
  try {
    owner = JSON.parse(content);
  } catch {
    // Created but not yet written, or written by a process that died at
    // that moment. Treat as stale only once it is clearly abandoned.
    const age = Date.now() - (await stat(path)).mtimeMs;
    return { stale: age > 30_000, holder: "unreadable lock file" };
  }

  const holder = `pid ${owner.pid} on ${owner.host}, since ${owner.createdAt}`;

  if (
    owner.host === hostname() &&
    typeof owner.pid === "number" &&
    !processIsAlive(owner.pid)
  ) {
    return { stale: true, holder };
  }

  return { stale: false, holder };
}

async function acquireLock(path: string, timeoutMs: number): Promise<() => Promise<void>> {
  const owner: LockOwner = {
    pid: process.pid,
    host: hostname(),
    token: randomUUID(),
    createdAt: new Date().toISOString(),
  };
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    try {
      const handle = await open(path, "wx");
      try {
        await handle.writeFile(JSON.stringify(owner), "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }

    const { stale, holder } = await lockIsStale(path);

    if (stale) {
      // Move the abandoned lock aside rather than deleting it in place.
      await rename(path, `${path}.stale-${randomUUID()}`).catch(() => {});
      continue;
    }

    if (Date.now() >= deadline) {
      throw new OfflineStoreLockedError(path, holder);
    }

    await new Promise((resolve) => setTimeout(resolve, 25 + Math.random() * 50));
  }

  return async () => {
    const content = await readIfExists(path);
    if (content !== undefined && content.includes(owner.token)) {
      await rm(path, { force: true });
    }
  };
}

// ---------------------------------------------------------------------
// Journal
// ---------------------------------------------------------------------

/** Test hook: simulate the process stopping at a point inside a commit. */
export type CommitFaultPoint = "after-journal" | "after-first-file";

export class SimulatedCrash extends Error {
  constructor(point: CommitFaultPoint) {
    super(`simulated crash ${point}`);
    this.name = "SimulatedCrash";
  }
}

type Changes = Partial<Record<StoreFile, string>>;

function parseJournal(path: string, content: string): Changes {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    fail(path, "invalid JSON");
  }

  if (!isObject(parsed) || parsed.version !== 1 || !isObject(parsed.files)) {
    fail(path, "expected { version: 1, files: {...} }");
  }

  const changes: Changes = {};

  for (const [file, value] of Object.entries(parsed.files)) {
    if (!(STORE_FILES as readonly string[]).includes(file) || typeof value !== "string") {
      fail(path, `unexpected journal entry ${file}`);
    }
    // Never apply content that would itself be malformed.
    PARSERS[file as StoreFile](join(dirname(path), file), value);
    changes[file as StoreFile] = value;
  }

  return changes;
}

async function applyChanges(
  directory: string,
  changes: Changes,
  faultAt?: CommitFaultPoint
): Promise<void> {
  const journalPath = join(directory, JOURNAL_FILE);
  const files = Object.keys(changes) as StoreFile[];

  // 1. Record the whole commit. From here on it will complete.
  await writeFileAtomic(journalPath, JSON.stringify({ version: 1, files: changes }));

  if (faultAt === "after-journal") {
    throw new SimulatedCrash(faultAt);
  }

  // 2. Apply each file atomically.
  for (const [index, file] of files.entries()) {
    await writeFileAtomic(join(directory, file), changes[file]!);

    if (faultAt === "after-first-file" && index === 0) {
      throw new SimulatedCrash(faultAt);
    }
  }

  // 3. The commit is complete.
  await rm(journalPath, { force: true });
  await syncDirectory(directory);
}

/** Completes a commit that was interrupted. Returns true if one was found. */
async function recoverJournal(directory: string): Promise<boolean> {
  const journalPath = join(directory, JOURNAL_FILE);
  const content = await readIfExists(journalPath);

  if (content === undefined) {
    return false;
  }

  await applyChanges(directory, parseJournal(journalPath, content));
  return true;
}

// ---------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------

export interface OfflineStore {
  readonly directory: string;
  /** Validated contents (copies; change them and pass them to commit). */
  readonly nonces: UsedNonce[];
  readonly events: PendingEvent[];
  readonly exists: { readonly nonces: boolean; readonly events: boolean };
  /** True if an interrupted commit was completed when the store was opened. */
  readonly recovered: boolean;
  /** Atomically replaces one or both files. */
  commit(changes: { nonces?: UsedNonce[]; events?: PendingEvent[] }): Promise<void>;
}

export interface OfflineStoreOptions {
  /** How long to wait for another process's lock (default 10 s). */
  lockTimeoutMs?: number;
  /** Test hook only. */
  faultAt?: CommitFaultPoint;
}

/**
 * Opens the offline store under an exclusive lock, completes any
 * interrupted commit, validates both files, and runs fn. The lock is
 * released when fn finishes or throws.
 */
export async function withOfflineStore<T>(
  directory: string,
  fn: (store: OfflineStore) => Promise<T>,
  options: OfflineStoreOptions = {}
): Promise<T> {
  await mkdir(directory, { recursive: true });

  const release = await acquireLock(
    join(directory, LOCK_FILE),
    options.lockTimeoutMs ?? 10_000
  );

  try {
    const recovered = await recoverJournal(directory);
    await removeInterruptedWrites(directory);

    const noncesPath = join(directory, NONCES_FILE);
    const eventsPath = join(directory, EVENTS_FILE);
    const noncesContent = await readIfExists(noncesPath);
    const eventsContent = await readIfExists(eventsPath);

    let nonces =
      noncesContent === undefined ? [] : parseUsedNonces(noncesPath, noncesContent);
    let events =
      eventsContent === undefined ? [] : parsePendingEvents(eventsPath, eventsContent);

    const exists = {
      nonces: noncesContent !== undefined,
      events: eventsContent !== undefined,
    };

    const store: OfflineStore = {
      directory,
      get nonces() {
        return structuredClone(nonces);
      },
      get events() {
        return structuredClone(events);
      },
      exists,
      recovered,
      async commit(changes) {
        const files: Changes = {};

        if (changes.nonces) {
          const content = JSON.stringify(changes.nonces, null, 2);
          parseUsedNonces(noncesPath, content);
          files[NONCES_FILE] = content;
        }

        if (changes.events) {
          const content = JSON.stringify(changes.events, null, 2);
          parsePendingEvents(eventsPath, content);
          files[EVENTS_FILE] = content;
        }

        if (Object.keys(files).length === 0) {
          return;
        }

        await applyChanges(directory, files, options.faultAt);

        if (changes.nonces) {
          nonces = structuredClone(changes.nonces);
          exists.nonces = true;
        }
        if (changes.events) {
          events = structuredClone(changes.events);
          exists.events = true;
        }
      },
    };

    return await fn(store);
  } finally {
    await release();
  }
}

/** The data directory used by the offline scripts. */
export function defaultDataDirectory(): string {
  return join(process.cwd(), "data");
}
