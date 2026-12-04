# MediTrace Backend Data Contract

This document defines how client applications (the Flutter app) must read
MediTrace data from Firestore. The blockchain is the source of truth. The
indexer is the only writer of every collection below except the product
catalog. Clients only read.

`src/readModel/verification.ts` (`resolveMedicineVerification`) is the
reference implementation of the read path. `npm run lookup -- <gtin> <serial>`
runs it against the configured Firestore project.

## 1. Sources of truth

| Question | Answered by | Never answered by |
| --- | --- | --- |
| Is this unit registered (authentic)? | `medicine_lookup` + `medicine_units` | `medicines` (catalog) |
| Lifecycle (Registered / Dispatched / Received) | `medicine_units.status` | catalog `status` |
| Safety (quarantine / recall / expiry) | `medicine_units` + both `batches` docs | catalog `status` |
| Batch number, expiry date | `medicine_units` (on-chain values) | catalog (informational only) |
| Product name, strength, manufacturer name, images | `medicines/{gtin}` (catalog) | — |
| How fresh is the indexed data? | `indexer_checkpoints/{chainId}_{contract}` | — |

The catalog (`medicines`, imported from CSV by `import_medicines.py`) is
product information only. Its `status` field (for example "Genuine") must not
be shown as a verification result.

## 2. Collections

| Collection | Document id | Purpose |
| --- | --- | --- |
| `medicine_lookup` | `{gtin14}_{encodeURIComponent(serial)}` | Scan key → on-chain `medicineId` (identity only) |
| `medicine_units` | `medicineId` (lowercase `0x…`) | Lifecycle and unit-level restrictions |
| `batches` | `MFR_{mfrBatchKey}` / `GLOBAL_{globalBatchKey}` | Batch-level restrictions |
| `participants` | lowercase address | Manufacturer / distributor roles |
| `defect_reports`, `transfer_authorizations` | see indexer schema | Audit data |
| `blockchain_events` | `{chainId}_{contract}_{txHash}_{logIndex}` | Raw event log (with `canonical` flag) |
| `materialized_event_receipts` | event id | Idempotency record per applied event |
| `indexer_checkpoints` | `{chainId}_{contract}` | Ingestion progress and status |
| `medicines` | GTIN as imported (13 or 14 digits) | Product catalog (not indexer-owned) |

Identity formulas (identical to the contract):

- `medicineId = keccak256(abi.encode(gtin, serialNumber))`
- `mfrBatchKey = keccak256(abi.encode(manufacturer, gtin, batchNumber))`
- `globalBatchKey = keccak256(abi.encode(gtin, batchNumber))`

`gtin` is the exact string the manufacturer registered on-chain. A scanned
GTIN-14 `0890…` and a registered GTIN-13 `890…` produce different
`medicineId`s, so clients must not derive `medicineId` from a scan. They use
`medicine_lookup`.

## 3. GTIN normalization

A scan key uses the GS1 AI (01) form: digits only, 8, 12, 13 or 14 digits,
left-padded with zeros to 14. Anything else is `INVALID_INPUT`. The serial
number (AI 21) is used exactly as scanned and URI-encoded in the document id.

## 4. Verification read path

1. Read `indexer_checkpoints/{chainId}_{contract}`. If it is missing, `HALTED`
   or `RECOVERING`, the result is **degraded**: show it with a "data may be
   out of date" notice.
2. Normalize the GTIN. If that fails → `INVALID_INPUT`.
3. Read `medicine_lookup/{scanKey}`.
   - Missing, or `chainId`/`contractAddress` differ from the app's
     configured deployment → `NOT_REGISTERED`.
   - `ambiguous == true` → `AMBIGUOUS` (more than one on-chain registration
     maps to this scan key; do not show as genuine).
4. Read `medicine_units/{medicineId}`. Missing → `NOT_REGISTERED` (the lookup
   is a derived index; for example a chain reorganization may have removed the
   registration).
5. Read `batches/MFR_{mfrBatchKey}` and `batches/GLOBAL_{globalBatchKey}`.
6. Compute effective safety in this order (mirrors the contract's
   `_checkRestriction`, plus expiry):
   unit recall → manufacturer-batch recall → global-batch recall →
   unit quarantine → manufacturer-batch quarantine → global-batch quarantine →
   expired (`now > expiryTimestamp`, end of expiry day UTC) → normal.
   If either batch document is missing and no recall/quarantine applies, the
   unit is **not verified as safe**.
7. Read `medicines/{gtin14}`, falling back to the 13-digit form, for product
   information. If the catalog's `batchNumber`/`expiryDate` differ from the
   on-chain values, the on-chain values win and the difference is reported as
   a conflict.

Result shape: `verdict`, `lifecycle`, `safety` (`status`, `isSafe`,
`reason`, or null when it could not be verified), `product`, `conflicts`,
`indexer` (`status`, `lastIndexedBlock`, `checkpointTimestampSec`,
`degraded`).

Display rule: show "genuine" only for `REGISTERED` with `safety.isSafe ==
true`. A `REGISTERED` unit with `safety == null` or `isSafe == false` must
show the safety reason.

## 5. Freshness and stale data

- Indexed data lags the chain by the configured finality depth plus the poll
  interval. `lastIndexedBlock` and `checkpointTimestampSec` tell the client
  how current it is.
- Expiry is time-based and never written by an event. Clients must evaluate
  it at display time from `expiryTimestamp`. A stored "safe" result must not
  be reused after expiry.
- Batch restrictions are stored only on `batches` documents, not copied onto
  units. A unit document alone never proves a unit is safe.
- `blockchain_events` with `canonical == false` were removed by a chain
  reorganization. Clients must ignore them.
- Scan history stored by the app is a record of what was shown at the time,
  not current state. Re-resolve before relying on it.

## 6. Write ownership and recovery

- Only the indexer writes indexer collections. Each event is materialized in a
  Firestore transaction together with its receipt, so replays after a crash
  or restart are no-ops. `medicine_lookup` is updated after materialization
  and is idempotent. It is also backfilled at daemon startup.
- Transient Firestore errors (unavailable, deadline exceeded, aborted,
  resource exhausted) release the lease and are retried on the next poll.
  They do not halt the indexer.
- Other errors set the checkpoint to `HALTED`. After fixing the cause, run
  `npm run resume`. Progress is kept and already-applied events are skipped.
- `npm run verify` compares Firestore with contract state at the checkpoint's
  `lastIndexedBlock` and lists every mismatch. It only reads.
