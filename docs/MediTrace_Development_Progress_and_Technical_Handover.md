# MediTrace – Development Progress Report and Technical Handover

**Branch:** `main`. The development branch `fix/offline-domain-validation` (head `561d77b`) was merged into `main` through GitHub pull request #1 as merge commit `bd06fcb`.
**Base before the work:** `main` at `be78498`. The merge brought in 8 development commits.
**Report location:** `docs/MediTrace_Development_Progress_and_Technical_Handover.md`
**Report date:** 4 December 2026

This report is built from the recorded development sessions: requests, audits, implementation reports, test runs and terminal output. It is not a fresh inspection of the code. Section 8 lists the places where the session record is incomplete.

---

## Contents

1. [Summary](#1-summary)
2. [How the work was carried out](#2-how-the-work-was-carried-out)
3. [Development history, phase by phase](#3-development-history-phase-by-phase)
4. [Technical areas](#4-technical-areas)
5. [Testing](#5-testing)
6. [Final status](#6-final-status)
7. [Technical reference for the team](#7-technical-reference-for-the-team)
8. [Gaps in the session record](#8-gaps-in-the-session-record)

---

## 1. Summary

The work started from a technical issues report listing 12 potential problems in MediTrace, plus a blockchain handover note. It was done as controlled error correction. Each phase followed the same cycle:

1. a read-only audit;
2. an implementation proposal;
3. implementation and tests;
4. a report and owner review;
5. a single, scoped commit, only after explicit approval.

Eight commits were produced, pushed, and merged into `main` through pull request #1 (merge commit `bd06fcb`):

| # | Commit | Subject | Area |
|---|---|---|---|
| 1 | `9252329` | build(blockchain): enable optimizer in default build profile | Contract size and build |
| 2 | `c51c987` | fix(blockchain): validate trusted EIP-712 domains offline | Issue 1 |
| 3 | `5389a18` | refactor(blockchain): centralize trusted network configuration | Issue 2 |
| 4 | `d1fe4da` | fix(blockchain): make offline nonce and receipt persistence atomic | Offline queue |
| 5 | `586406e` | fix(blockchain): make receipt synchronization crash-safe and idempotent | Sync engine |
| 6 | `6c6518b` | feat(indexer): consistent backend read model, transient-failure recovery and chain verification | Indexer and Firestore |
| 7 | `2aee6a0` | feat(app): verify scanned medicines against the ledger read model | Flutter app |
| 8 | `561d77b` | fix(blockchain): harden offline synchronization recovery and retries | Sync hardening and sanitization |

**What did not change across all phases:**
- the Solidity contract's functionality;
- the event schemas;
- the `TransferAuthorization` signed schema;
- the packet formats;
- Firebase configuration, security rules and data;
- the `computer_vision/` folder.

**Final validated state:**

| Suite | Result |
|---|---|
| Hardhat | 196 passing, 0 failing |
| Blockchain `npx tsc --noEmit` | passed |
| `git diff --check` | passed |
| Indexer | 189/189, last run in Phase 5 |
| Flutter | 48/48 and `flutter analyze` clean, Phase 6 |

**Not yet done:**
- testing against live Firebase or Firestore;
- testing against production or public RPC nodes;
- testing on a physical Android device.

Those are covered by the Phase 7 readiness audit (section 3.10), which found the blockers to end-to-end testing.

---

## 2. How the work was carried out

### 2.1 Repository and environment

- **The downloaded ZIP is not a Git repository.** `Downloads/MediTrace-main` was a plain copy with no history. Apart from line endings, it was identical to `origin/main`.
- **Where the real clone is.** The real clone was found on the Windows Desktop, with `origin` set to `https://github.com/nireeksharajiv/MediTrace.git`.
- **Fetch and fast-forward.** `git fetch` showed the local `main` at `341d5e0`, 3 commits behind `origin/main` (`be78498`): `2e19f9f`, `5b8aae7` and `be78498`. On approval, it was fast-forwarded. No merge, rebase or reset was used.
- **The working branch.** `fix/offline-domain-validation` was created from `be78498`.
- **Why the work moved into WSL.** Windows Smart App Control blocked Hardhat's native module (`edr.win32-x64-msvc.node`), so Hardhat could not run on Windows. The control was not bypassed. Instead, Ubuntu was set up under WSL2 and the repository was cloned to `~/meditrace`, with Node 24 installed through nvm.
- **Where everything runs.** All blockchain and indexer commands, and all Git operations, ran inside WSL.
- **Flutter.** It cannot run from the WSL path. Analysis and tests therefore ran with the Windows Flutter SDK on a byte-identical copy of `lib/` and `test/`, with packages resolved offline from the local cache, so nothing was downloaded.

### 2.2 Ground rules followed throughout

- **Protected areas stayed untouched:** the Solidity contract's functionality, Flutter (until Phase 6), Firebase and `computer_vision/`.
- **The trusted Issue 1 values were preserved exactly.** The contract address was never silently swapped for the fresh-node address `0x5FbDB…0aa3`.
- **`allowUnlimitedContractSize` was never used** to work around the contract-size limit.
- **Real runtime files were never touched.** The real `data/used-nonces.json` and `data/pending-events.json` were left alone. Tests run in isolated temporary directories (`mkdtemp`), and rehearsal runtime files were moved to `/tmp` in WSL.
- **Commits were controlled.** Each one staged only the reviewed files, by name. Checks before each commit:
  - `git status`;
  - `git diff --check`;
  - a CRLF check;
  - a secrets scan;
  - comparing the staged list with the approved list.
- **Commit identity and attribution.** Ubuntu has no Git identity configured, so each commit took the owner's Windows Git name and email as one-off `-c` options. No Git configuration was changed. All commits are authored by the repository owner, and commit messages carry no tool-attribution trailers (section 3.12).

---

## 3. Development history, phase by phase

### 3.1 Initial read-only audit (Issues 1 and 2)

- **Request:** a read-only audit of the repository. Check whether Issue 1 (offline EIP-712 chain ID and contract address validation) and Issue 2 (duplicated and inconsistent configuration) still exist. Check the Git status, propose corrections and a testing procedure, and change nothing.
- **Outcome:** both issues were confirmed as real. The work then moved to repository verification, the fast-forward and the baseline (section 2.1).
- **Baseline:**
  - `npm ci`;
  - indexer 161/161 tests passing (37 suites);
  - indexer `tsc` passing;
  - the Hardhat baseline initially blocked by Smart App Control, which led to the move to WSL.

### 3.2 Phase 1: contract size and the optimizer (`9252329`)

**Problem.** In WSL, `npx hardhat test` failed in `deployAndSetup()` with "trying to deploy a contract whose code is too large".

**Investigation (read-only).** The contract was recompiled in memory with the cached solc 0.8.34:

| Build | Runtime bytecode (limit 24,576 B) | Creation bytecode |
|---|---|---|
| `default` profile, no optimizer (what tests used) | **34,579 B, 10,003 B over the limit** | 36,561 B |
| Optimizer, runs 200 (same as `production`) | **19,149 B, 5,427 B under** | 20,062 B |
| Optimizer, runs 1 | 18,866 B | 19,779 B |
| viaIR + optimizer, runs 200 | 18,161 B | 19,278 B |

**Root cause: compiler configuration, not the contract code.**
- `hardhat test` uses the `default` build profile, which had no optimizer. Ignition deployments use `production`, which already had `optimizer: { enabled: true, runs: 200 }`.
- The contract grew from 472 to 1,144 lines in upstream commits `2e19f9f` (expiry) and `5b8aae7` (quarantine and recall), so the problem already existed on `origin/main`.
- The largest contributors to the unoptimised size:
  - compiler-generated ABI helpers (25.8%);
  - safety and recall logic (21.4%);
  - lifecycle functions (15.4%);
  - EIP-712 dispatch (13.2%).

**Options considered:**
- per-command `--build-profile production`: a stopgap only;
- viaIR: slower compilation, not needed;
- splitting into libraries or modules: not needed at 19.1 KB;
- `allowUnlimitedContractSize`: rejected.

**Change.** `blockchain/hardhat.config.ts`: the `default` profile gets `optimizer: { enabled: true, runs: 200 }`, matching `production`, with an explanatory comment. No Solidity or test changes.

**Result:** 90 Hardhat tests passing, `tsc` clean. This became the baseline for Issue 1.

### 3.3 Issue 1: offline EIP-712 domain validation (`c51c987`)

**Problem.** The offline scripts recovered the signer using the domain contained in the packet itself, so the chain ID and contract address were never checked against trusted values.
- **Reproduced before the fix:** a packet signed with the real manufacturer key for chain 1 and a different contract.
- **What happened:** `verify-offline-packet.ts` accepted it and stored the nonce, and `record-offline-receipt.ts` queued a `PENDING_SYNC` event carrying `chainId: 1` and the wrong contract.

**Changes:**

| File | Change |
|---|---|
| `blockchain/scripts/lib/trusted-domain.ts` (new) | The trusted domain (`MediTrace`, `1`, `31337`, `0xCf7E…0Fc9`) and the single shared `TransferAuthorization` type definition. `assertTrustedDomain()` checks name and version exactly, requires a positive decimal chain ID and a valid address, rejects extra domain fields, and returns the trusted domain. |
| `blockchain/scripts/verify-offline-packet.ts` | The domain is checked right after the format check, before the participant, expiry and signature checks and before any nonce write. Signature recovery uses the trusted domain. |
| `blockchain/scripts/record-offline-receipt.ts` | Same check. The queued event's `chainId` and `contractAddress` come from the trusted domain. |
| `blockchain/test/offline-domain-validation.test.ts` (new) | 17 tests. |

**Tests (17):**
- wrong chain ID, contract, name or version;
- 12 malformed chain IDs, including `"0x7a69"`, `-1`, `31337.5` and `null`;
- bad addresses, a missing domain, an extra `salt` field;
- signature recovery against an edited domain;
- real-script runs in a temporary folder, showing that rejected packets leave the nonce and queue files byte-for-byte unchanged.

**Result:** 107 passing (90 + 17). Valid packets and console output are unchanged.

### 3.4 Issue 2: centralized trusted configuration (`5389a18`)

**Audit findings:**

1. **Two different contract addresses were in use.** The offline flow used `0xCf7Ed3…0Fc9`. Four scripts (`check-deployment`, `setup-roles`, `register-test-medicine`, `test-secure-authorization`) and the indexer default used `0x5FbDB…0aa3`. These are different deployments:
   - `0x5FbDB…` is account #0's first deployment on a fresh node;
   - `0xCf7E…` is account #0's deployment at nonce 3.
2. **The indexer would never see the SN100005 events,** because it defaulted to the other address.
3. **Actors were defined two ways that agreed only by coincidence.** The offline scripts hard-coded addresses; the online scripts picked wallets by position (`wallets[1]`, `wallets[2]`).
4. **No online script checked that it was talking to the right deployment.**
5. **The indexer silently fell back to default** `CHAIN_ID` and `CONTRACT_ADDRESS` values.
6. **The EIP-712 name and version** were copied in six places.

**Decision (owner-approved).** One `localhost` profile, keeping the trusted address `0xCf7Ed3…0Fc9`:
- every script and the indexer were migrated to it;
- deployment validation is mandatory;
- the deployment to that address is reproducible on a fresh node;
- the indexer values are required.

**Changes (26 files):**

New:
- `blockchain/config/networks.json`: the single `localhost` profile, recording deployer account #0 at nonce 3.
- `blockchain/scripts/lib/config.ts`: strict, frozen loader.
  - Rejects bad checksums and unknown fields, including RPC URLs and keys.
  - No per-value environment overrides.
  - Refuses unknown networks.
  - Checks that the contract address is what the deployer produces at nonce 3.
- `blockchain/scripts/lib/deployment.ts`: the mandatory pre-flight check and `resolveActor()`.
  - The check: the live chain ID matches, contract code exists, and `eip712Domain()` returns the expected name, version, chain ID and contract.
  - `resolveActor()` selects a wallet by its configured address, not by position.
- `blockchain/scripts/lib/connect.ts`: `connectMediTrace()`, used by every online script; it always validates first.
- `blockchain/scripts/lib/local-deployment.ts` and `blockchain/scripts/deploy-local.ts`: the reproducible deployment. It sends three zero-value self-transfers, then deploys at nonce 3, giving `0xCf7Ed3…0Fc9`. It refuses to run if account #0 has already been used.
- `blockchain/test/network-config.test.ts`: 16 tests.
- `blockchain/DEPLOYMENT.md`: the procedure.

Modified:
- 15 scripts. No address literals remain in them, which a test enforces.
- `indexer/src/config/index.ts`: `CHAIN_ID` and `CONTRACT_ADDRESS` are required and strictly validated; `loadConfig(env)` accepts an environment object.
- `indexer/.env.example`.
- `indexer/tests/indexer.test.ts`: migration-required updates only.

**Results:**
- Hardhat 123 passing;
- indexer 163 passing;
- both `tsc` runs clean;
- full fresh-node rehearsal of the SN100005 flow: deployed at `0xCf7E…`, replay rejected, sync gave Confirmed 1.

**Behaviour notes recorded at the time:**
- `test-lifecycle.ts` fails if roles are already set. That was its existing behaviour.
- The indexer does not load `.env` automatically. Start it with `npx tsx --env-file=.env src/index.ts`.

### 3.5 Phase 3: atomic offline persistence (`d1fe4da`)

**Problems confirmed:**
1. **Receipts could be lost permanently.**
   - The nonce was saved by `verify-offline-packet.ts`, and the receipt was created later by a separate run of `record-offline-receipt.ts`.
   - If that run never happened, or happened after the authorization expired, the receipt could never be created.
   - Re-verifying was blocked as a replay; recording was blocked as expired.
2. **Concurrent scripts could erase each other's writes.**
   - `sync-pending-events.ts` read the whole queue and rewrote it later.
   - All writers shared one temporary file name.
3. **Writes were not crash-safe.** There was no `fsync`, so a power cut could leave an empty or truncated file.
4. **Malformed files caused raw errors.** Entries were never validated.
5. **Duplicate prevention relied on exact text comparison** and on only one script running at a time.

**Changes:**
- **New `scripts/lib/offline-store.ts`:**
  - A lock file, with automatic takeover of a stale lock left by a dead process. A lock held by a live process is never removed.
  - Atomic, durable writes: a unique temporary file, `fsync`, `rename`, then a directory `fsync`.
  - A journal for multi-file commits, rolled forward on the next run.
  - Strict validation. Malformed files are reported by name and never overwritten.
- **`verify-offline-packet.ts`** saves the nonce and queues the `PENDING_SYNC` receipt in one atomic commit.
- **`record-offline-receipt.ts`** is idempotent:
  - if the receipt is already queued, it reports success;
  - for a legacy nonce without a receipt, it creates the receipt;
  - expiry is judged at acceptance time.
- **`sync-pending-events.ts`** holds the lock for its whole run.
- **`DEPLOYMENT.md`:** steps 6–7 and a short section on the lock and journal files.

**Tests:** 22 new in `test/offline-queue.test.ts`:
- crash after the journal write;
- crash after the nonce-only write;
- temporary-file cleanup;
- 12 concurrent updates;
- live versus stale locks;
- eight malformed-file cases;
- script-level duplicate, expiry and recovery flows.

**Result:** 145 passing; fresh-node rehearsal confirmed.

**Behaviour changes:**
- `verify-offline-packet.ts` now queues the receipt itself; `record-offline-receipt.ts` became a confirmation step.
- `receiptTimestamp` is the time of acceptance.

### 3.6 Phase 4: crash-safe, idempotent synchronization (`586406e`)

**Problems confirmed:**
1. The transaction hash was saved only on confirmation, so a crash after sending lost track of the transaction.
2. There was no real retry handling: any error went back to `PENDING_SYNC`, with no count and no limit.
3. A timed-out wait led to a second transaction on the next run.
4. There was no permanent versus temporary distinction.
   - A receipt synced before dispatch was marked `REJECTED` for good. That is the normal order in the SN100005 flow, so a valid receipt could be lost.
   - Errors that can never succeed (expired medicine, wrong distributor) were retried forever.
5. Reconciliation looked only at the medicine's status, never at receipt events, and never checked confirmation depth.
6. Nothing prevented a second submission.

**Changes:**
- **New `scripts/lib/sync-engine.ts`:**
  - **Write-ahead submission record.** `{from, nonce, preparedAt}` is saved as `SYNCING` before broadcasting, and the hash as soon as the node returns it. Hardhat's JSON-RPC accounts do not support `eth_signTransaction`, so the hash cannot be known in advance, which is why the recorded nonce is the key.
  - **Restart resolution.** On restart, a submission resolves to mined, pending or void.
  - **Simulate before sending,** so a transaction that would fail is never sent.
  - **Failure classification:** `TEMPORARY`, `ACTION_REQUIRED` and `PERMANENT`.
  - **Bounded read retries:** 3 attempts, with backoff.
  - **Confirmation.** It requires the medicine `Received` by this distributor, plus a `MedicineReceived` or `MedicineReceivedUnderSafetyHold` log with the required confirmations. It records `confirmedBy` as `SUBMISSION` or `RECONCILED`.
- **`sync-pending-events.ts`** became a thin wrapper around the engine.
- **`offline-store.ts`** validates the submission record. A submission requires `SYNCING` status.

**Tests:** 19 in `test/sync-engine.test.ts`, plus 2 in `offline-queue.test.ts`:
- crashes at three points, each sending exactly one transaction;
- a pending transaction never resent;
- a dropped transaction resent with the same nonce;
- RPC failures;
- receipts before registration or dispatch;
- rejections;
- a revoked distributor;
- on-chain receipts, including one under a safety hold.

**Result:**
- 168 passing.
- Fresh node: a sync before dispatch now stays queued, and confirms after dispatch.

**Risks recorded then, most addressed later in section 3.9:**
- the event search started at block 0;
- 1 confirmation by default;
- no reorg reopening;
- `ACTION_REQUIRED` events retried without limit.

### 3.7 Phase 5: backend integration of the indexer and Firestore (`6c6518b`)

**Problems confirmed:**
1. **A brief Firestore outage halted the indexer permanently.**
   - Errors such as `UNAVAILABLE`, `DEADLINE_EXCEEDED`, `ABORTED` and `RESOURCE_EXHAUSTED` marked the checkpoint `HALTED`.
   - The daemon then exited, and there was no supported way to resume.
2. **Scans could not be connected to on-chain records.**
   - On-chain units are keyed by `keccak256(abi.encode(gtin, serial))` over the exact registered GTIN.
   - The catalog uses 13-digit GTINs, while scans produce 14 digits.
   - The app showed a hard-coded "Genuine".
3. **Batch quarantine and recall never reached a unit's safety status.** `computeEffectiveSafetyStatus` existed but was unused.
4. **There was no way to check Firestore against the chain.**

**Verified as already correct:**
- idempotent event and receipt writes;
- the checkpoint advancing only after a full chunk;
- the event ABI matching the compiled contract;
- RPC retry during materialization.

**Changes (16 files, all under `indexer/`):**
- **`src/firestore/index.ts`:** `isTransientFirestoreError`, which recognizes gRPC codes 4, 8, 10 and 14 by number or name and walks the `cause` chain.
- **`src/indexing/orchestrator.ts`:** on a transient Firestore error, it releases the lease and keeps the checkpoint `SYNCED`, and the daemon retries. It calls the `projectReadModel` hook after each materialized event.
- **`src/indexing/types.ts`, `src/indexing/index.ts`:** matching type and export additions.
- **`src/indexing/resume.ts`:** `resumeHaltedCheckpoint`, which moves `HALTED` to `SYNCED` with a version compare-and-set, keeps progress and clears the lease.
- **`src/readModel/lookup.ts`:** the `medicine_lookup` collection.
  - ID: `{gtin14}_{encodeURIComponent(serial)}`.
  - It holds identity only, no status, so it never goes stale.
  - Conflicting 13- and 14-digit registrations are marked `ambiguous` rather than overwritten.
  - It is filled on `MedicineRegistered` and backfilled at startup, and is never deleted.
- **`src/readModel/verification.ts`:** `resolveMedicineVerification`. It reads:
  1. the checkpoint (degraded if `HALTED` or `RECOVERING`);
  2. the catalog (product information only);
  3. the lookup, which must match the deployment scope;
  4. the unit;
  5. the manufacturer and global batch documents.

  It then applies safety in the contract's order. It never reports a medicine as safe when a batch document is missing, and it records conflicts.
- **`src/readModel/consistency.ts`:** `verifyAgainstChain` reads contract state at the checkpoint's last indexed block and compares it with:
  - units, batches and participants;
  - each event against its receipt, and the reverse;
  - each unit against its lookup entry.

  It reports invalid documents as mismatches instead of throwing, a bug the integration test found.
- **`src/readModel/index.ts`:** barrel export.
- **`src/index.ts`, `src/ops.ts`, `package.json`:** the `verify`, `lookup`, `resume` and `backfill-lookup` commands; a "run `npm run resume`" hint when `HALTED`.
- **`BACKEND_DATA_CONTRACT.md`:** collections, precedence, GTIN normalization, the read path, and freshness rules for the app.
- **Tests:**
  - `tests/backend.test.ts`: 26 tests;
  - `tests/helpers/mockFirestore.ts`: a copy of the existing mock with failure injection;
  - `tests/integration.hardhat.test.ts`: skipped unless `MEDITRACE_INTEGRATION_RPC_URL` and `MEDITRACE_INTEGRATION_CONTRACT` are set.

**Issues during implementation:**
- `computeEffectiveSafetyStatus` throws on a missing batch document, so the resolver was corrected to handle that case first.
- A test fixture placed two registrations at the same block and log index.
- A duplicated `});` had to be removed.
- Files written over the WSL path had CRLF endings and were normalized to LF, after checking how the committed versions were stored.

**Results:**
- indexer 189/189;
- Hardhat 168;
- both `tsc` runs clean;
- integration test on a fresh Hardhat node 5/5, run twice. It used the real indexer and an in-memory Firestore, and showed:
  - the indexed history matches the chain;
  - a 14-digit scan of a 13-digit registration resolves to Received/NORMAL;
  - restart is idempotent;
  - an injected outage stays `SYNCED`;
  - batch quarantine is reflected;
  - corruption is detected.

### 3.8 Phase 6: Flutter verification (`2aee6a0`)

**Problems confirmed:**
1. **"Genuine" or "Verified" was shown with no check behind it.** The scan page started in `verified`, even offline. Neither page read blockchain-derived data.
2. **The GS1 parser had gaps.**
   - It never extracted the batch number (AI 10).
   - For raw codes, it searched for "21" and "17" anywhere in the string, which could match digits inside the GTIN.
   - It accepted only 13- or 14-digit GTINs.
3. **Manual GTIN search polluted `scan_history`.** It logged the catalog's serial as a scan, so different users searching the same GTIN made that serial look "Suspicious".
4. **Wrong error message.** A Firestore error on manual search showed "Unable to decode GS1 Data Matrix".

**No indexer incompatibility was found.**

**Changes (17 files, under `lib/` and `test/`, no new packages):**
- **`gs1_parser_service.dart`:** a proper element-string parser.
  - Handles GS separators, `]d2`-style prefixes, and fixed- and variable-length AIs.
  - Extracts AI 10.
  - Keeps the bracketed and `GTIN=` formats and the existing return keys.
- **`lib/features/verification/domain/gtin.dart`:** GTIN normalization and the scan key, identical to the indexer, sharing the same test values.
- **`lib/features/verification/domain/medicine_verification.dart`:** models and safety rules in the contract's order.
- **`lib/features/verification/data/verification_data_source.dart`:** the Firestore data source, behind an interface.
- **`lib/features/verification/data/medicine_verification_repository.dart`:** follows `BACKEND_DATA_CONTRACT.md`. It handles errors, timeouts and permissions, and the cached-data and out-of-date flags.
- **`lib/core/config/backend_config.dart`:** chain ID and contract set with `--dart-define`, defaulting to the trusted localhost profile.
- **`offline_medicine_page.dart` (scan page):** the results are Checking, Not verified (offline), Registered, Expired, Recalled, Quarantined, Safety not verified, Not registered, Ambiguous, Unavailable (with Retry), Cannot verify (no serial) and Suspicious.
  - It flags differences between the printed and registered batch and expiry.
  - It is split into "Printed on the pack", "Ledger record" and "Product information (catalog)".
  - Every result explains that registration does not prove the physical product is genuine.
- **`medicine_page.dart` (manual search):** labelled "Product info only", with no catalog Status row and no fake serial logged.
- **Also changed:** `home_page.dart` (the error message), `verification_state.dart`, `verification_badge.dart`, `verification_result.dart` (batch number) and `widgets/verification_presentation.dart`.
- **Tests:**
  - `gs1_parser_test.dart`;
  - `verification_test.dart`;
  - `medicine_verification_page_test.dart` (widget tests);
  - `helpers/fakes.dart`.

**Results:**
- `flutter analyze`: no issues, after two style infos were fixed;
- `flutter test`: 48/48 (8 existing, 40 new);
- the committed files are byte-identical to the tested copy.

### 3.9 Sync hardening and error sanitization (`561d77b`)

**Specification:** requirements A–E: bounded retries, transaction-hash recovery, failure states, error sanitization and receipt verification. Also failure-injection tests, an offline regression check and documentation of design limitations.

**Requirement matrix, before and after:**

| Requirement | Before | After |
|---|---|---|
| A1 Configurable retry limit | PARTIAL | PASS |
| A2 Transient vs permanent | PASS | PASS |
| A3 Permanent failures not stuck in `PENDING_SYNC` | PARTIAL | PASS |
| A4 Queue compatibility | PASS | PASS |
| A5 Retry exhaustion observable | MISSING | PASS |
| B1 Hash saved before waiting | PASS | PASS |
| B2 Recovery after interruption | PASS | PASS |
| B3 Hashes checked against receipts | PARTIAL | PASS |
| B4 Uncertain RPC answers | PASS | PASS |
| B5 Inconsistent mempools across nodes | MISSING | PASS |
| B6 NOT_FOUND from one node is not proof of a drop | MISSING | PASS |
| B7 No resend while possibly pending | PARTIAL | PASS |
| C Four distinguishable states | PARTIAL | PASS |
| D Error sanitization | MISSING | PASS |
| E1–E5 Receipt checks | PARTIAL | PASS |
| E6 Idempotent duplicates | PASS | PASS |

**Implemented in three groups:**
1. **Sanitization.**
   - New `scripts/lib/sanitize-error.ts`, placed in `lib/` with the other modules rather than at the `scripts/sanitize-error.ts` path the specification named.
   - Wired into the engine's classification, logs, persisted `lastError` and the new `onRetry` callback.
   - Wired into the catch handlers of 15 CLI scripts.
2. **Bounded retries and the `FAILED` state.**
   - `maxRetries` (default 20), `MEDITRACE_SYNC_MAX_RETRIES`, requeue with `MEDITRACE_SYNC_RETRY_FAILED=1`, and the exported `syncState()` mapping.
   - The store accepts `FAILED` and validates `retries`, `missingSince` and `replacedHashes`.
3. **Multi-node recovery and receipt verification.**
   - Observer nodes and `MEDITRACE_SYNC_OBSERVER_RPC_URLS`; the CLI checks each node's chain ID and never prints the URLs.
   - The `dropGraceMs` grace period (120 s).
   - Local re-checking of event logs and full receipt verification.

**Result after the first round:** 192 passing (24 new tests).

**Safety review.** A targeted review of multi-RPC recovery found four genuine defects, all fixed:
1. **Unreachable observers were treated as silence.** With every observer down, the primary's NOT_FOUND plus the grace period was enough to resend. Fix: `onNodes` reports the answer as incomplete when any observer fails, and absence is never concluded from an incomplete answer.
2. **Replacements were not pinned to the recorded nonce.** If the primary's next nonce differed, the original and the replacement could both be mined. The contract would revert the second, wasting gas without double-receiving. Fix: a replacement is sent only with the same sender and the same nonce; otherwise the record is kept as `ACTION_REQUIRED` and nothing is sent.
3. **Replacement cycles did not count toward the retry limit.** Fix: each replacement attempt counts, and at the limit the event becomes `FAILED` without sending.
4. **`test-onchain-authorization.ts` printed a raw `String(error)`.** Fix: it now goes through the sanitizer.

Also covered by the review:
- An uncertain submission with no recorded hash is no longer resent at once.
- The legacy `SYNCING` path also refuses to act on incomplete answers.
- It was confirmed that an older version of the scripts refuses a queue containing `FAILED` without overwriting it. This was tested against the previous HEAD in an isolated copy.

**Final changes before commit:**
- The original error is no longer retained anywhere. The `originalError` export and its internal lookup were removed, and `SanitizedError` holds only redacted strings and scalars.
- A distinct `replaceable` resolution state was introduced.
- `OFFLINE_SYNC.md` explains that with a single RPC node, the same-nonce replacement is a controlled replacement strategy, not proof that the original was dropped.

**Problems hit during implementation:**
- A provider echoing free-text keys slipped past the redaction patterns. Fixed by collecting the exact secret values from the request's URL, headers and body.
- Regex escaping in a template literal.
- A test expected a different replacement hash, but Hardhat's replacement is byte-identical.
- TypeScript union narrowing on the resolution type.
- A test assumption about own-property `undefined` class fields.

**Final result:**
- **Hardhat:** 196 passing, 0 failing.
- **`tsc --noEmit`:** passed.
- **`git diff --check`:** passed.
- **Commit size:** 22 files, 1,963 insertions and 155 deletions.
- **Runtime folders:** `data/` and `packets/` did not exist.
- **Protected areas:** `git diff -- contracts/` was empty.

### 3.10 Phase 7A: Firebase and Firestore readiness audit (read-only, no commit)

Each finding is marked **Repo** (established from the repository) or **External** (needs the Firebase Console or the project owner to confirm).

| Area | Status | Basis |
|---|---|---|
| Firebase configuration | PARTIALLY READY | Repo. One project, `meditrace-8967a`, from `android/app/google-services.json`, which is tracked and contains one Firebase Android API key (value not reproduced). There is no `firebase_options.dart`. `main.dart` initializes Firebase on Android only. |
| Firestore rules | NOT CONFIGURED in the repo | Repo. No `firestore.rules`, `firebase.json`, `.firebaserc` or index file exists, in the working tree or in history. |
| Deployed rules | UNKNOWN | External. Must be checked in the Console. |
| Android | PARTIALLY READY | Repo. Never tested on a device. |
| iOS, web, desktop | NOT CONFIGURED | Repo. |
| Test project or emulator | NOT CONFIGURED | Repo. `indexer/.env.example` points at the same project as the app. |
| Indexer credentials | Not present | Repo. No `indexer/.env` and no service-account file. |
| Safe testing today | READY, in-memory only | Repo. The Phase 5 and 6 tests. |

**Collections the app reads for verification:** `medicine_lookup`, `medicine_units`, `batches` and `indexer_checkpoints`. All are single-document reads, with no collection queries.

**Other collections:**
- `medicines`: product information only.
- `scan_history`: one add, plus one equality query on `serialNumber` (limit 20).

**Blockers to end-to-end testing:**
- no rules in the repository;
- no isolated environment, so any live run would write to `meditrace-8967a`, which may be production;
- no indexer credentials;
- unknown data in that project.

**Data-loss risk.** `import_medicines.py` deletes the entire `medicines` collection before re-importing it. Do not run it against a shared project.

### 3.11 Push and attribution cleanup

- The latest commit was amended to remove a tool-attribution trailer.
- With explicit approval, the 7 older commits were reworded with a scripted interactive rebase onto `origin/main`.
  - **The only change:** deleting the trailer line from each message.
  - **Safety net:** a temporary recovery reference was created first, and deleted afterwards on request.
- **Verified for each of the 8 commits:**
  - identical tree and patch;
  - identical order, author and author date;
  - identical message apart from the trailer.
- **Final checks:** `git diff origin/main...HEAD --check` passed, and the working tree was clean.
- **The push:** a normal (non-force) push with `git push -u origin fix/offline-domain-validation`. The first attempt failed locally before reaching GitHub, because the credential-helper path was quoted wrongly; nothing was sent. The retry succeeded.

**Old to new hashes:**

| Old | New |
|---|---|
| `e16bb5c` | `9252329` |
| `10d0bea` | `c51c987` |
| `23d2d8c` | `5389a18` |
| `5d86a6d` | `d1fe4da` |
| `92c051c` | `586406e` |
| `90ffa84` | `6c6518b` |
| `c3a58d5` | `2aee6a0` |
| `ea12302` / `4fc1336` | `561d77b` |

### 3.12 Consolidation into `main`

- **The merge.** The branch was merged into `main` through GitHub pull request #1, as a normal two-parent merge commit `bd06fcb` with parents `be78498` and `561d77b`.
  - All 8 development commits are preserved unchanged.
  - The merged file tree is identical to `561d77b`, so the merge adds no changes of its own.
  - No commit carries co-author or tool-attribution trailers.
- **This report** was then added to `main` as `docs/MediTrace_Development_Progress_and_Technical_Handover.md`, in a separate documentation-only commit.
- **Branch cleanup.** After this report reached `main`, the `fix/offline-domain-validation` branch was scheduled for deletion, locally and on GitHub, so that `main` is the only project branch. All of its commits are in `main`.

---

## 4. Technical areas

### 4.A Blockchain

| Topic | Implementation |
|---|---|
| Optimizer | `default` and `production` profiles both use optimizer runs 200. Runtime size 19,149 B, leaving about 22% headroom under EIP-170. |
| Trusted network configuration | `config/networks.json` is loaded by `scripts/lib/config.ts` and frozen. No environment overrides for trusted values. |
| EIP-712 | `trusted-domain.ts`. Offline signature recovery always uses the trusted domain, never the packet's. Online scripts verify the contract's `eip712Domain()` before acting. |
| Offline authorization | `TransferAuthorization`: gtin, serialNumber, batchNumber, manufacturer, distributor, nonce, expiresAt. The domain is validated before any other check or write. |
| Nonce management | Nonces are deployment-scoped in `used-nonces.json`, and replays are rejected. The nonce and its receipt are saved in one journaled commit. |
| Atomic persistence | Unique temporary file, `fsync`, `rename`, directory `fsync`. A journal rolls multi-file commits forward. A lock with stale-lock takeover. |
| Receipt persistence | `verify-offline-packet.ts` queues `PENDING_SYNC` immediately. `record-offline-receipt.ts` is idempotent and recovers legacy nonces that have no receipt. |
| Crash recovery and idempotent sync | Write-ahead `submission` record. Restart resolution to mined, pending, void or replaceable. `CONFIRMED` events are skipped; a second receipt for the same medicine is `RECONCILED`. |
| Retry and failure classification | `TEMPORARY`, `ACTION_REQUIRED` or `PERMANENT`. Read retries 3 per run. `maxRetries` 20 per event, then `FAILED`. Operator requeue. |
| Transaction-hash recovery | The hash is saved the moment the node returns it. Replaced hashes are kept in `submission.replacedHashes`. |
| Multiple RPC nodes | Observer nodes. Positive evidence from any one node is enough. Absence needs every node to answer, plus the `dropGraceMs` grace period. Replacement uses the same sender and nonce only. |
| Receipt and lifecycle-event validation | Medicine `Received` by this distributor, and the event log re-checked locally (address, `medicineId`, distributor). The receipt must have the same hash, `success` status, `to` equal to the contract, and the event in the same block. |
| Confirmation depth | Configurable; defaults to 1, which suits local Hardhat. |
| Error sanitization | `sanitize-error.ts`, applied to logs, `lastError`, `onRetry` and all CLI output (section 4.E). |

### 4.B Offline sync engine

**State mapping** (computed by `syncState()`; documented in `OFFLINE_SYNC.md`):

| Sync state | Persisted form |
|---|---|
| Pending | `PENDING_SYNC` without `lastErrorKind`, or `SYNCING` (a transaction may be in flight) |
| Retryable failure | `PENDING_SYNC` or `SYNCING` with `lastErrorKind` `TEMPORARY` or `ACTION_REQUIRED`, plus `lastError` and `retries` |
| Permanent failure | `REJECTED` (`PERMANENT`), or `FAILED` (retry limit reached, with `failedAt`) |
| Confirmed | `CONFIRMED`, with `transactionHash`, `blockNumber`, `confirmedAt` and `confirmedBy` |

**Storage** (in `<cwd>/data`, git-ignored):
- `used-nonces.json`
- `pending-events.json`
- `offline-store.journal.json`
- `offline-store.lock`

**Retry limits:**
- `readAttempts` 3, with exponential backoff, applied only to `TEMPORARY` errors.
- `maxRetries` 20 per event. An event with a transaction in flight is never set to `FAILED`.

**Uncertain broadcasts.** A submission with no recorded hash is resolved through the recorded nonce. It is never resent while it may still be pending.

**Same-sender, same-nonce replacement.** This is only allowed when all of the following hold:
- every configured node answered, and none knows the transaction or shows the nonce used;
- the grace period has elapsed, if a hash was recorded;
- the primary node's next nonce equals the recorded nonce.

Each replacement attempt counts toward `maxRetries`.

**Crash recovery.** The journal is completed first, then each submission is resolved before anything else is sent.

**CLI and environment** (`scripts/sync-pending-events.ts`):

| Variable | Purpose |
|---|---|
| `MEDITRACE_SYNC_MAX_RETRIES` | positive integer; default 20 |
| `MEDITRACE_SYNC_RETRY_FAILED=1` | requeues `FAILED` events |
| `MEDITRACE_SYNC_OBSERVER_RPC_URLS` | comma-separated observer nodes; each node's chain ID is checked, and the URLs are never printed |

The summary prints the Confirmed, Pending, Rejected, Failed and Requeued counts.

### 4.C Backend and indexer

- **Event indexing:** the existing orchestrator with checkpoint lease fencing. Events are saved per block group, then materialized. Materialization is idempotent through `materialized_event_receipts`. The reorg recovery manager is unchanged.
- **Read model:**
  - `medicine_lookup/{gtin14}_{encodeURIComponent(serial)}`, an identity mapping that is never deleted and is marked `ambiguous` on conflict;
  - `medicine_units`;
  - `batches` (`MFR_{key}` and `GLOBAL_{key}`);
  - `indexer_checkpoints`;
  - the `medicines` catalog, for product information only.
- **GTIN and serial lookup:** `normalizeGtin` keeps digits only, accepts lengths 8, 12, 13 and 14, and pads to 14. The Flutter app uses the same rule.
- **Unit and batch status:** `resolveMedicineVerification` combines lifecycle, unit, manufacturer-batch and global-batch restrictions and expiry, in the contract's order. A missing batch document gives "safety not verified".
- **Checkpoints and freshness:** a `HALTED` or `RECOVERING` checkpoint flags results as possibly out of date. A transient Firestore error keeps the checkpoint `SYNCED`. `npm run resume` recovers `HALTED`.
- **Chain verification:** `npm run verify` reads contract state at the last indexed block, compares it with Firestore and reports mismatches. It only reads.
- **Recovery and backfill:** `npm run backfill-lookup`, also run at startup. Both are idempotent.

### 4.D Flutter app

- **GS1 parsing:** a full element-string parser for raw DataMatrix content. It handles symbology prefixes, FNC1/GS separators and fixed- and variable-length AIs, and extracts GTIN (01), batch (10), expiry (17) and serial (21).
- **Verification flow:** scan, normalize the GTIN, read `medicine_lookup`, then the unit, then both batch documents, then apply the safety rules. Records from another deployment (chain ID or contract mismatch) are ignored.
- **Results:** Checking, Not verified (offline), Registered, Expired, Recalled, Quarantined, Safety not verified, Not registered, Ambiguous, Unavailable (with Retry), Cannot verify and Suspicious.
- **Safety messaging:** every result states that the ledger confirms registration, not physical authenticity, because a copied code can match a real registration. The catalog's "Genuine" status is no longer shown.
- **Known limitations:**
  - **Firestore rules unknown.** If clients cannot read the four collections, every scan shows "Unavailable".
  - **Deployment setting.** A non-localhost build must pass its chain ID and contract with `--dart-define`.
  - **Freshness.** It is judged by checkpoint status, not by age.
  - **Offline scans.** They check only the printed expiry date until the connection returns.
  - **Copied-code check.** It still uses a placeholder device ID.
  - **Platforms.** Firebase is initialized on Android only.

### 4.E Security and reliability

| Problem | Why it mattered | Fix |
|---|---|---|
| Offline domain not validated | A packet signed for another chain or contract was accepted and queued | Trusted-domain check before any other check or write |
| Two contract addresses in use; actors chosen by wallet position | Scripts and the indexer acted on different deployments without noticing | One validated profile; mandatory deployment check; actors chosen by address |
| Nonce without its receipt; non-durable, unlocked writes | Valid receipts could be lost permanently, or erased by a concurrent script | Journaled atomic commits, `fsync`, lock, strict parsing |
| Hash lost on crash; blind resend | Duplicate transactions; lost tracking | Write-ahead submission; resolution by nonce; simulate before sending |
| Pre-dispatch receipt marked `REJECTED` | Valid receipts lost in the normal order of the flow | Classified `TEMPORARY` |
| Unbounded retries | Events stuck forever, with no signal | `maxRetries`, the `FAILED` state, operator requeue |
| One node's NOT_FOUND triggered a resend | Possible double broadcast while the original was still alive | Observer quorum, grace period, same-nonce-only replacement |
| Receipts trusted from the node's filtered log | Inconsistent or wrong data could confirm an event | Full local receipt and event verification |
| Credentials in errors | RPC URLs and keys could leak into logs, the queue file or callbacks | `sanitize-error.ts` (section 4.A); original errors never retained |
| Transient Firestore error halted the indexer | The backend stopped permanently after a brief outage | Transient classification; `resume` command |
| App showed "Genuine" with no check behind it | Misleading safety claim | Ledger verification and an explicit registration disclaimer |

**What the sanitizer removes:**
- URL user info, paths and query strings;
- `Request body:` lines;
- `Authorization` values and Bearer, Basic and Token tokens;
- secret-named fields;
- the exact secret values carried by the request (URL segments, query values, auth headers and body fields);
- the values of secret-named environment variables (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `MNEMONIC`, `CREDENTIAL` and `RPC_URL`), including hex keys without their `0x` prefix.

---

## 5. Testing

### 5.1 Tests that were run and passed

**Hardhat suite progression:**

| Point | Result |
|---|---|
| After the optimizer change | 90 passing |
| After Issue 1 | 107 passing |
| After Issue 2 | 123 passing |
| After Phase 3 | 145 passing |
| After Phase 4 | 168 passing |
| After sync hardening, first round | 192 passing |
| **Final** | **196 passing, 0 failing** |

**Other checks:**

| Check | Result | When |
|---|---|---|
| Blockchain `npx tsc --noEmit` | Passed | Final |
| `git diff --check` | Passed | Final; also `git diff origin/main...HEAD --check` after the rewrite |
| Indexer suite | 161 (baseline), then 163 (Issue 2), then **189/189** | Phase 5. The integration suite is skipped by default. |
| Indexer `tsc --noEmit` | Passed | Phase 5 |
| Indexer integration test on a fresh local Hardhat node, with in-memory Firestore | 5/5, run twice | Phase 5 |
| `flutter analyze` | No issues | Phase 6 |
| `flutter test` | 48/48 | Phase 6 |
| Fresh-node SN100005 rehearsals | Confirmed 1, Pending 0, Rejected 0 | Issue 2, Phase 3 and Phase 4 |

### 5.2 Tests not performed

| Not performed | Reason |
|---|---|
| Live Firebase or Firestore, including real transaction contention and index requirements | No test project, emulator or rules in the repository. The only project may be production (section 3.10). |
| Firestore emulator | Not installed. Downloading it needs explicit approval, which was not given. WSL has no Java. |
| Firestore security rules | Not in the repository; the deployed rules are unknown. |
| Production, public or testnet RPC (for example Sepolia) | Out of scope, and connecting was not permitted. All chain tests used local Hardhat nodes. |
| Physical Android device, or a full app build against a live backend | Not done. The app was tested with an in-memory fake data source and widget tests only. |
| iOS and web | Not configured. |
| Indexer suite rerun after Phases 6 and 7 | The indexer was not modified after Phase 5, so its last recorded result is 189/189. |

---

## 6. Final status

**Completed, pushed and merged into `main`:**
- contract-size fix;
- Issues 1 and 2;
- atomic offline persistence;
- crash-safe and idempotent synchronization;
- sync hardening (bounded retries, multi-node recovery, receipt verification, sanitization);
- indexer read model, transient-failure recovery and chain verification;
- Flutter ledger verification.

**Completed but only partly validated:**
- **Indexer read model and resolver:** validated against a real local chain, but only with an in-memory Firestore.
- **Flutter verification:** validated with fakes and widget tests only.

**Untested:**
- the live Firestore path;
- security rules;
- device behaviour;
- public-network behaviour (confirmation depth, gas, real mempools).

**Known limitations:**
- **Offline authorization and medicine expiry.** The authorization does not bind the medicine's expiry date. Medicine expiry is enforced only on-chain, at sync time. Changing that would mean changing the signed schema and the contract, so it was deliberately not done.
- **Two different timestamps.** `receiptTimestamp` is when the device recorded the receipt locally. `receivedAt` is the block time of the sync transaction. They must never be treated as the same thing.
- **Receipt verification trusts the configured RPC nodes as a group.** It catches inconsistent answers, but not a set of colluding nodes.
- **A transaction that stays pending indefinitely** (for example, underpriced) needs an operator to replace it.
- **The sync event search starts at block 0, and confirmations default to 1.** Both are fine locally but need configuration for a public network.
- **`medicine_lookup` is never cleaned up after a reorg.** Readers treat such entries as "not registered", so answers stay correct. `verify` reads whole collections, which won't scale to large data.
- **Upstream issues 3–12** of the original technical issues report were not addressed item by item (section 8).

**Remaining work, in recommended order:**
1. **The project owner confirms the role of `meditrace-8967a`** (production or development), exports the deployed Firestore rules, and states whether the read-model collections hold data.
2. **Choose a test environment:** either the Firestore emulator (needs download approval and a `firebase.json`; an app emulator hook would be a Flutter change), or a separate development Firebase project with credentials kept in an uncommitted `.env`.
3. **Draft `firestore.rules` and test them in the emulator only.** They should allow single-document reads (no listing) of the four read-model collections and `medicines`, and a validated create on `scan_history`, with no client writes to indexer-owned collections. Deploying them needs separate approval.
4. **End-to-end run:** local Hardhat, then the indexer, then the emulator or test project, then the app on an Android device. Cross-check with `npm run verify` and `npm run lookup`.
5. **Before any public network:** add a starting block and confirmation depth to the trusted configuration, and add a network profile (for example Sepolia) with its own reviewed values.
6. **Re-review the original technical issues report** against `main`, to confirm which of issues 3–12 the phases above have already covered.

**Recommended next phase:** Phase 7B. Set up an isolated Firestore environment and run the end-to-end validation, after the owner confirms step 1.

---

## 7. Technical reference for the team

### 7.1 Files and directories

```
blockchain/
  hardhat.config.ts              optimizer in the default and production profiles
  config/networks.json           trusted localhost profile (the only source of trusted values)
  DEPLOYMENT.md                  local deployment and the SN100005 procedure
  OFFLINE_SYNC.md                sync states, retries, recovery rules, sanitization, limitations
  scripts/
    deploy-local.ts              reproducible deployment to 0xCf7E…0Fc9
    verify-offline-packet.ts     domain check, then signature, then atomic nonce + receipt
    record-offline-receipt.ts    idempotent confirmation and recovery
    sync-pending-events.ts       CLI wrapper around the sync engine
    lib/
      config.ts                  strict configuration loader
      trusted-domain.ts          trusted EIP-712 domain and TransferAuthorization types
      deployment.ts              pre-flight deployment check, resolveActor
      connect.ts                 connectMediTrace() (always validates)
      local-deployment.ts        nonce-3 deployment logic
      offline-store.ts           lock, journal, atomic writes, strict parsing
      sync-engine.ts             submission, recovery, classification, receipt verification
      sanitize-error.ts          credential redaction
  test/
    offline-domain-validation.test.ts
    network-config.test.ts
    offline-queue.test.ts
    sync-engine.test.ts
    sanitize-error.test.ts
indexer/
  BACKEND_DATA_CONTRACT.md       the read contract for the app
  src/readModel/                 lookup.ts, verification.ts, consistency.ts, index.ts
  src/indexing/resume.ts         resume a HALTED checkpoint
  src/ops.ts                     verify, lookup, resume, backfill-lookup
  tests/backend.test.ts
  tests/integration.hardhat.test.ts
  tests/helpers/mockFirestore.ts
lib/                             Flutter app
  core/config/backend_config.dart
  core/services/gs1_parser_service.dart
  features/verification/{domain,data}/
test/                            Flutter tests
```

### 7.2 Commands

**Blockchain** (run from `blockchain/`, in WSL or Linux):

```bash
npx hardhat test
npx tsc --noEmit
npx hardhat node                                              # fresh node; leave it running
npx hardhat run scripts/deploy-local.ts --network localhost   # must be account #0's first transaction
npx hardhat run scripts/check-deployment.ts --network localhost
npx hardhat run scripts/setup-roles.ts --network localhost
npx hardhat run scripts/create-authorization-packet.ts --network localhost
npx hardhat run scripts/verify-offline-packet.ts
npx hardhat run scripts/record-offline-receipt.ts
npx hardhat run scripts/prepare-SN100005.ts --network localhost
npx hardhat run scripts/sync-pending-events.ts --network localhost
```

**Indexer** (run from `indexer/`):

```bash
npm test
npx tsc --noEmit
npx tsx --env-file=.env src/index.ts      # dotenv is not loaded automatically
npm run verify | npm run lookup | npm run resume | npm run backfill-lookup
```

**Flutter:**

```bash
flutter analyze
flutter test
flutter run --dart-define=<chain ID and contract keys from backend_config.dart>
```

The exact `--dart-define` key names are in `lib/core/config/backend_config.dart`. This report does not reproduce them (section 8).

### 7.3 Environment variables

| Variable | Component | Purpose |
|---|---|---|
| `MEDITRACE_SYNC_MAX_RETRIES` | Sync CLI | Retry limit per event (default 20) |
| `MEDITRACE_SYNC_RETRY_FAILED=1` | Sync CLI | Requeue `FAILED` events |
| `MEDITRACE_SYNC_OBSERVER_RPC_URLS` | Sync CLI | Comma-separated observer nodes; may contain keys, never printed |
| `CHAIN_ID`, `CONTRACT_ADDRESS` | Indexer | **Required**; must match `config/networks.json` |
| `START_BLOCK`, RPC and Firebase settings | Indexer | See `indexer/.env.example`. Keep real values in an uncommitted `.env`. |
| `MEDITRACE_INTEGRATION_RPC_URL`, `MEDITRACE_INTEGRATION_CONTRACT` | Indexer tests | Enable the local-node integration test |
| `FIRESTORE_EMULATOR_HOST` | Indexer | Standard `firebase-admin` behaviour for pointing at an emulator. Not configured in this repository. |

Trusted values (chain ID, contract, EIP-712 domain, actors) deliberately have **no** environment overrides. Changing them means a reviewed change to `config/networks.json`.

### 7.4 Offline sync workflow

1. The manufacturer creates and signs an authorization packet (`create-authorization-packet.ts`).
2. Offline, the distributor runs `verify-offline-packet.ts`:
   - format check;
   - trusted-domain check;
   - participants, authorization expiry and signature;
   - an atomic commit of the nonce and a `PENDING_SYNC` receipt.
3. `record-offline-receipt.ts`, which is optional and idempotent, confirms that the receipt is queued.
4. Back online, `sync-pending-events.ts`:
   - takes the lock and completes any journal;
   - resolves earlier submissions;
   - simulates, records the sender and nonce, sends, and records the hash;
   - verifies the receipt and event at the required depth;
   - marks the event `CONFIRMED`, or classifies the failure.

### 7.5 Data flow: blockchain → indexer → Flutter

```
MediTrace contract (local Hardhat, 31337, 0xCf7E…0Fc9)
   │  lifecycle and safety events
   ▼
Indexer orchestrator ── blockchain_events, materialized_event_receipts
   │  materialize
   ▼
Firestore read model: medicine_units, batches, participants, …
   │  projectReadModel on MedicineRegistered, plus startup backfill
   ▼
medicine_lookup/{gtin14}_{serial}  +  indexer_checkpoints (freshness)
   │  single-document reads (BACKEND_DATA_CONTRACT.md)
   ▼
Flutter: GS1 scan → normalize the GTIN → lookup → unit → batches → verdict + disclaimer
```

`npm run verify` closes the loop by comparing Firestore with contract state at the last indexed block.

### 7.6 Key decisions

- **One trusted `localhost` profile at `0xCf7Ed3…0Fc9`,** reproduced with the nonce-3 deployment, rather than switching to the fresh-node address.
- **Trusted values are code-reviewed configuration,** not environment variables.
- **The optimizer is on for tests too,** so tests run the same bytecode that gets deployed. Splitting the contract into modules was deferred.
- **No Solidity or schema changes.** The expiry and timestamp limitations are documented instead.
- **Absence of a transaction is never proof that it was dropped.** Replacement only reuses the same sender and nonce.
- **`medicine_lookup` holds identity only,** so it cannot go stale. Status always comes from the units and batches.
- **The app states that ledger registration is not proof of physical authenticity.**
- **One scoped commit per phase,** each reviewed before it was made.

---

## 8. Gaps in the session record

- **The original technical issues report.** It listed 12 issues. The session record names only Issue 1 (offline EIP-712 chain ID and contract validation) and Issue 2 (duplicated and inconsistent configuration). The titles and wording of issues 3–12 are not recorded here. After Issue 2, the work was organized by phase instead, so this report cannot map those issues one by one.
- **The blockchain handover note's full contents** are not reproduced here.
- **Per-file line counts** were recorded only for some commits:

  | Commit | Size |
  |---|---|
  | Issue 1 | 469 added, 38 removed |
  | Phase 3 | 1,472 added, 475 removed |
  | Phase 4 | 1,184 added, 210 removed |
  | Phase 5 | 2,042 added, 3 removed |
  | Phase 6 | 2,045 added, 184 removed |
  | Sync hardening | 1,963 insertions, 155 deletions |

  Figures were not recorded for the optimizer and Issue 2 commits.
- **The `--dart-define` key names** for the Flutter build were not recorded in the session summary. Read them from `backend_config.dart`.
- **No in-session record of a parallel tool session.** The sync phase's working-copy check found no uncommitted parallel changes; anything done elsewhere is not covered here.
