# Offline receipt synchronization

How queued offline receipts (`data/pending-events.json`) reach the chain,
how failures are handled, and what the offline workflow does not
guarantee. The code is `scripts/lib/sync-engine.ts`,
`scripts/lib/offline-store.ts` and `scripts/lib/sanitize-error.ts`. The
script is `scripts/sync-pending-events.ts`.

## Event states

The persisted `status` values stay compatible with earlier queue files. The
only addition is `FAILED`. A queue file written before this change is read
unchanged. A version of the scripts older than this change refuses a file
that contains `FAILED`, and reports it as malformed; it never overwrites
such a file.

| Synchronization state | Persisted form |
| --- | --- |
| Pending synchronization | `PENDING_SYNC` without `lastErrorKind`, or `SYNCING` (a receipt transaction may be in flight; `submission` holds its sender, nonce and hash) |
| Retryable failure | `PENDING_SYNC` or `SYNCING` with `lastErrorKind` `TEMPORARY` or `ACTION_REQUIRED`, `lastError`, and `retries` |
| Permanent failure | `REJECTED` (the receipt can never be applied, `lastErrorKind` `PERMANENT`), or `FAILED` (the retry limit was reached, `failedAt` set) |
| Confirmed synchronization | `CONFIRMED`, with `transactionHash`, `blockNumber`, `confirmedAt` and `confirmedBy` (`SUBMISSION` or `RECONCILED`) |

`syncState(event)` in `sync-engine.ts` computes this mapping.

## Bounded retries

- Failures are classified:
  - `TEMPORARY`: network errors, timeouts, server errors, or a medicine that is not yet dispatched.
  - `ACTION_REQUIRED`: the distributor is not authorized, an unknown revert, an RPC authentication failure (HTTP 400/401/403/404/405), an RPC method that is missing or disabled, or chain data that fails receipt verification.
  - `PERMANENT`: the medicine is expired, belongs to the wrong distributor, or the event is for another deployment.
- Within one run, a read-only RPC call is retried only on `TEMPORARY` errors: `readAttempts`, default 3, with exponential backoff.
- Every run that ends in a retryable failure with no transaction in flight increments `retries`. At `maxRetries` (default 20) the event becomes `FAILED`. Set the limit with `MEDITRACE_SYNC_MAX_RETRIES`.
- An event with a transaction in flight (`SYNCING` with `submission`) is never set to `FAILED`, because its transaction may still be mined. It is resolved first.
- `FAILED` events are not processed again until an operator requeues them: run with `MEDITRACE_SYNC_RETRY_FAILED=1` (the `retryFailed` option). This resets `retries` and sets `requeuedAt`.
- `onRetry(info)` is called before each retry within a run. It receives the operation, the attempt, the delay and a sanitized error.

## Transaction recovery

1. Before broadcasting, the sender and nonce are saved (`SYNCING` with `submission`).
2. The transaction hash is saved as soon as the node returns it, before waiting for confirmations.
3. On the next run, the submission is resolved by asking the primary node and every observer node (`observers` in the context, or `MEDITRACE_SYNC_OBSERVER_RPC_URLS` for the script). If the primary fails, the run stops for this event and the submission is kept. An unreachable observer is logged and makes the answer incomplete.
   - **Positive evidence from any one node is enough:**
     - A verified receipt means the transaction was mined. The chain state then decides.
     - A reverted or unverifiable receipt, or a latest nonce above the recorded one, means the nonce was used, so this transaction can never become the receipt. A new transaction may take any free nonce.
     - A known transaction, or a pending nonce above the recorded one, means it is still pending, and nothing is sent.
   - **Absence of evidence needs every node:** NOT_FOUND from a node is never treated as proof that a transaction was lost. Absence is used only if every configured node answered and none knows the hash or shows the nonce in use. While an observer is unreachable, the event stays `SYNCING`, nothing is sent and no grace period starts.
   - **Grace period:** with a recorded hash, even unanimous absence counts only after the hash has stayed unknown for `dropGraceMs` (default 120 s, tracked in `submission.missingSince`).
   - **Same-nonce replacement only:** such a transaction is not known to be lost. That includes an uncertain submission with no recorded hash. It is only ever replaced by a transaction with the same sender and the same nonce, so at most one of them can ever be mined. If the primary's next nonce differs, nothing is sent and the record is kept (`ACTION_REQUIRED`). The old hash is kept in `submission.replacedHashes`.
   - **With a single RPC node** (no observers), "every configured node" is that one node. The same-nonce replacement after `dropGraceMs` is then a controlled replacement strategy, not proof that the original was dropped. The original may still exist in a mempool that node cannot see, but it competes for the same nonce, so it cannot be mined in addition. Configure observers (`MEDITRACE_SYNC_OBSERVER_RPC_URLS`) to make a replacement less likely while the original is still alive.
   - Each replacement attempt counts toward `maxRetries`. At the limit the event becomes `FAILED`, nothing is sent, and the record is moved to `lastSubmission`.
4. A transaction is never sent while an earlier submission may still be pending. Even a late duplicate cannot double-receive: the contract accepts one receipt per medicine, and the later transaction reverts.

## Receipt verification

An event is `CONFIRMED` only when all of these hold:

1. On-chain, the medicine is `Received` and `dispatchedTo` is this distributor.
2. A `MedicineReceived` or `MedicineReceivedUnderSafetyHold` log exists, not removed, emitted by the configured contract, with `medicineId` = keccak256(abi.encode(gtin, serial)) and `distributor` = this distributor. The node's filter is checked again locally.
3. The log has the required confirmations.
4. The transaction receipt of that log exists, has the same hash, has status `success`, and its `to` is the configured contract.
5. The receipt itself contains the expected event with matching arguments, emitted by the configured contract, in the same block as the log.

If any check fails, the event is not confirmed and nothing is sent again:

- A receipt that is not yet available is `TEMPORARY`.
- Inconsistent data is `ACTION_REQUIRED`, and is bounded by the retry limit.

Processing is idempotent:

- `CONFIRMED` events are skipped.
- A second queued receipt for the same medicine is confirmed (`RECONCILED`) against the same transaction.
- Concurrent runs are serialized by the queue lock.

## Error sanitization

`scripts/lib/sanitize-error.ts` removes credentials from errors before they
reach:

- `lastError` in the queue file
- the `log` output
- the `onRetry` callback
- the error output of every CLI script

The CLI scripts use `formatError` or `sanitizedMessage`.

It removes:

- **URLs:** user info is dropped, and any path or query is replaced with `[REDACTED]`.
- **Request bodies:** viem's `Request body:` lines.
- **Authorization and tokens:** `Authorization` values, and `Bearer`, `Basic` and `Token` tokens.
- **Secret-named fields:** values of fields such as `apiKey`, `token`, `secret`, `password` and `privateKey`.
- **Exact credential values:** those carried by the error chain (URL path segments, query values, auth headers, secret body fields), and the values of secret-named environment variables (`*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*RPC_URL*`, ...).

Nested causes are sanitized recursively. Request URLs, bodies and headers
are not copied. The original error is not retained: no property, cause or
exported function of the module leads back to it. Error classification
works on the original only inside the catch block that received it.

## Design limitations

### Medicine expiry

- Authorization expiry (`expiresAt`) and medicine expiry are separate concepts.
- `TransferAuthorization` (gtin, serialNumber, batchNumber, manufacturer, distributor, nonce, expiresAt) does not bind the medicine's expiry date.
- Offline verification checks only that the authorization was unexpired when it was accepted. It is not proof that the medicine was within its shelf life.
- The medicine's expiry is enforced only on-chain, when the receipt is synchronized: `receiveMedicine` reverts with `Medicine expired`, and the event is `REJECTED`. A medicine that expires between offline acceptance and synchronization is therefore rejected at synchronization.
- Binding medicine expiry into the offline authorization would change the signed schema and the contract, so it is not part of this change.

### Receipt timestamps

- `receiptTimestamp` in the queue is when this device recorded the receipt locally. It is the authorization's acceptance time.
- `receivedAt` on-chain is the block timestamp of the receipt transaction, which is the time of synchronization.
- The two can differ by any amount of offline time. Neither may be treated as the other. The sync engine never writes one into the other, and confirmation records the transaction hash and block, not a time.

### Other limitations

- Receipt verification trusts the answers of the configured RPC nodes. Consistency checks between the event log, the receipt and the medicine state catch inconsistent answers, but not a fully colluding node set.
- A transaction that stays pending indefinitely (for example underpriced) is never abandoned automatically. It needs operator action, such as replacing it from the distributor account.
- Only free-text credentials that can be recognized are redacted: by URL, field name, auth scheme, or a value known from the request or the environment. A raw private key written into free text with no such context cannot be told apart from a transaction hash.
