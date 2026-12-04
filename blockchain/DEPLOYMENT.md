# MediTrace local deployment

How to reproduce the trusted local MediTrace deployment and run the
offline authorization (SN100005) workflow on a fresh Hardhat node.

## Trusted configuration

All scripts read one reviewed file: [`config/networks.json`](config/networks.json).
Its `localhost` profile holds the trusted values:

| Value | localhost |
| --- | --- |
| Chain ID | `31337` |
| MediTrace contract | `0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9` |
| EIP-712 domain | name `MediTrace`, version `1` |
| Admin | `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266` (Hardhat account #0) |
| Trusted manufacturer | `0x70997970C51812dc3A010C7d01b50e0d17dc79C8` (account #1) |
| Distributor | `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` (account #2) |
| Deployment | deployer account #0 at nonce `3` |

These are public Hardhat development accounts. Never use their keys on a
real network.

- The values cannot be overridden by environment variables. Changing them is
  a reviewed change to `networks.json`.
- Offline verification (`verify-offline-packet.ts`, `record-offline-receipt.ts`)
  accepts only packets for this exact domain.
- Every online script validates the deployment before doing anything: the chain
  ID, that contract code exists at the configured address, and that the
  contract's `eip712Domain()` matches. Scripts must be run with
  `--network localhost`; any other network has no profile and is refused.

## Why the address is reproducible

A contract's address depends only on the deployer and the deployer's nonce.
`0xCf7Ed3…0Fc9` is the contract created by account #0 at nonce 3, i.e. its
fourth transaction. A plain first deployment on a fresh node lands at
nonce 0 (`0x5FbDB2315678afecb367f032d93F642f64180aa3`), which is a different
deployment and is rejected.

`scripts/deploy-local.ts` reproduces the configured address. On a fresh node
it sends three zero-value self-transfers from account #0, which deploy
nothing and change no contract state. Then it deploys MediTrace at nonce 3
and validates it. Running it again does nothing if the valid deployment
already exists. It refuses to run, without sending anything, if account #0 has
already used nonce 3 for something else.

**Run `deploy-local.ts` before any other transaction on the node.** If any
account #0 transaction runs first (for example `setup-roles.ts`), restart the
node.

## Procedure (fresh node)

All commands run from the `blockchain/` directory (in WSL on this project's
Windows machines).

1. Start a fresh local node and leave it running (terminal 1):

   ```bash
   npx hardhat node
   ```

2. Deploy MediTrace at the configured address (terminal 2):

   ```bash
   npx hardhat run scripts/deploy-local.ts --network localhost
   ```

   Expected: three `Advanced deployer nonce` lines, then
   `MediTrace deployed at 0xcf7ed3…0fc9 (deployer nonce 3)`.

3. Confirm the deployment:

   ```bash
   npx hardhat run scripts/check-deployment.ts --network localhost
   ```

4. Authorize the manufacturer and distributor:

   ```bash
   npx hardhat run scripts/setup-roles.ts --network localhost
   ```

5. Create the signed authorization packet (`packets/authorization-SN100005.json`):

   ```bash
   npx hardhat run scripts/create-authorization-packet.ts --network localhost
   ```

6. Offline verification. In one atomic step this stores the nonce in
   `data/used-nonces.json` and queues the `PENDING_SYNC` receipt in
   `data/pending-events.json`; a second run is rejected as a replay:

   ```bash
   npx hardhat run scripts/verify-offline-packet.ts
   ```

7. Confirm the receipt is queued. This changes nothing if it already is, and
   recovers the receipt for a nonce accepted without one (data from an earlier
   version):

   ```bash
   npx hardhat run scripts/record-offline-receipt.ts
   ```

8. Register SN100005 and dispatch it with the signed authorization:

   ```bash
   npx hardhat run scripts/prepare-SN100005.ts --network localhost
   ```

9. Synchronize the pending receipt (final status `RECEIVED`):

   ```bash
   npx hardhat run scripts/sync-pending-events.ts --network localhost
   ```

10. Optional: show the lifecycle history:

    ```bash
    npx hardhat run scripts/read-lifecycle-events.ts --network localhost
    ```

`packets/`, `data/` and `ignition/deployments/` are local runtime files and
are git-ignored.

The offline scripts lock `data/` while they run (`data/offline-store.lock`)
and write through a journal (`data/offline-store.journal.json`), so an
interrupted run is completed by the next one. A malformed data file stops
every offline script with an error naming the file; it is never overwritten.
A lock left by a script that crashed is taken over automatically.

Stopping the node discards all chain state; start again from step 1.

`test-lifecycle.ts` is a standalone demo. It authorizes the roles itself and
therefore fails with `Already authorized` after `setup-roles.ts`; run it on
a freshly deployed contract (after step 2 only).

## Indexer

`CHAIN_ID` and `CONTRACT_ADDRESS` are required, with no defaults. For the local
node they must match the `localhost` profile; `indexer/.env.example` does
(a blockchain test enforces it). The indexer does not load `.env` by itself:

```bash
cd ../indexer
cp .env.example .env    # then set the Firebase values
npx tsx --env-file=.env src/index.ts
```

At startup the indexer checks the chain ID, that contract code exists, and
that the MediTrace event signatures are present at `CONTRACT_ADDRESS`.

## Offline synchronization

Retry limits, failure states, transaction recovery, receipt verification,
error sanitization and the design limitations of the offline workflow
(authorization vs. medicine expiry, local vs. on-chain receipt time) are
described in [`OFFLINE_SYNC.md`](OFFLINE_SYNC.md).

## Tests

```bash
npx hardhat test                  # blockchain (includes config and deployment tests)
npx tsc --noEmit -p .             # blockchain type-check
cd ../indexer && npm test && npx tsc --noEmit
```
