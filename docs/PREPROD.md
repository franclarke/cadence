# Preprod installation (Phase 3)

One resumable command installs the public Cadence demo on **Preprod** and records only public evidence in `off-chain/deployments/preprod.json`.

```bash
just build                                # build the Aiken blueprint and off-chain library
just -f off-chain/Justfile preprod-demo      # = cd off-chain && npm run start -- preprod-demo
```

## Inputs

- `../.env`: `CARDANO_NETWORK=preprod` (or blank) and **`INDEXER_URL` empty**.
- `off-chain/.env.local` (gitignored): `MNEMONIC` of the funded Preprod test wallet, plus `DEMETER_API_KEY` (a `cardano-preprod` key) or `BLOCKFROST_API_KEY` (a `preprod…` project id).
- About **120 tADA** at the primary address (account 0) for a fresh run. About 75 tADA stays locked in the three schedules and the Settings/WalletConfig/wallet UTxOs, and 6 tADA are stake deposits. The 6 tADA certification fee goes to the treasury, which is the primary address, so it comes back. The command checks the balance first and prints the address to fund.

Before it builds anything, the command refuses to run unless the target is Preprod. It checks the network name, that no devnet is set, the key or endpoint, the indexer's `genesis` (magic 1, Preprod system start) and that its tip is fresh.

## What it does (one transaction per step)

| Step | Transaction |
| :--- | :--- |
| `settings` | Cadence `Settings`: unpaused, 2 ADA per schedule, treasury = primary |
| `governance` | `RegisterCredential` of the 2-of-3 governance native script (skipped if registered) |
| `walletConfig` | `WalletConfig {A, B, C; threshold 2}`, governed by that script (A+B sign) |
| `smartWallet` | Smart Wallet (admin = governance), registering `fee_cap` and `quorum_auth` (A+B sign) |
| `batch` | Certified batch of 3 schedules, organizational locker = `Script(quorum_auth)`: investor (irrevocable, cliff in 30 days), contributor (revocable, 1/3 vested), ready-to-claim (past its cliff) |
| `claim` | The beneficiary (primary) claims the vested part of *ready-to-claim*; a continuation keeps the rest |
| `revoke` | 2-of-3 `quorum_auth` revoke of *contributor*: its vested, unclaimed share stays in a frozen continuation, and the unvested rest is refunded to the primary |

Start dates are backdated, so the claim and the revoke run straight away, with no clock advance. `batch_cert` does not tie `start_time` to the mint time. Recovery dates are months away.

**Demo keys.** Members A, B and C are CIP-1852 accounts 0, 1 and 2 (`m/1852'/1815'/{0,1,2}'/0/0`) of the same `MNEMONIC`. They belong to one demo operator: they show how 2-of-3 works, not independent custody. A is the existing funded wallet, and B and C only sign. Only their key hashes and derivation paths are written down.

## Output

`deployments/preprod.json` keeps the existing `settings` and `smartWallet` entries, so `status` and `lineage` work unchanged. It adds `preprodDemo`: script hashes, member key hashes, the batch id, schedule refs and dates, the claim and revoke results, and each step's `status`, tx hash and validity bound. Links are `explorers.cardanoscanTx + txHash` (or `cexplorerTx`).

```bash
just -f off-chain/Justfile status              # live Settings + per-step status and links
just -f off-chain/Justfile lineage <batch_id>  # certified lineage of the demo batch
```

The web app (`just frontend`, see [`frontend/README.md`](../frontend/README.md)) opens on this demo batch. It verifies the batch's lineage and the live Settings through the Preprod provider before it shows the batch as certified. The 2-of-3 revoke above is an external, multi-key action. The app shows a quorum revoker but never signs for one.

## Recovery

Re-run the same command after any interruption: timeout, crash, rate limit or Ctrl-C.

- Every transaction has a validity upper bound: 10 min, or 5 min for the revoke. A checkpoint (`signed`) is written **before** submission and updated at `submitted` and `confirmed`.
- On a re-run, a step already on chain is marked confirmed. A step that is not on chain yet but still valid gets the **same signed bytes** resubmitted (same hash, so it lands at most once). These bytes live in `deployments/preprod.pending.json`, which is gitignored. The step is rebuilt only once the chain's tip is more than 2 minutes past the old bound, because the ledger can no longer accept that transaction. The dead hash is kept under `abandoned`.
- If the ledger refuses a transaction, the command stops and prints when a re-run may rebuild it.
- An existing `preprod.json` is checked on chain before it is reused: Settings fee and pause state and owner key, the WalletConfig members and threshold, the wallet NFT, `quorum_auth` registration and confirmed tx hashes. If anything does not match, the command stops and changes nothing. To start a new installation, move the file aside.
- `deployments/preprod.lock` blocks concurrent runs. If no run is active, delete it.

## Verified public demo

Batch ID `add9bdb579ec4343db6c3ee821431b5089283bc2fde7c4d035c30b83665206c0`. The [deployment record](../off-chain/deployments/preprod.json) contains all seven confirmed transactions.

The configuration outputs are each at index `#0` of their launch transactions. [Settings](https://preprod.cexplorer.io/tx/ae3595175cb5369103bd7ccc07a201d8e0697acf4de5799988a7bb7947b56771) · [WalletConfig](https://preprod.cexplorer.io/tx/78fcf68618e38de54bf1728becac64eadcfd36ace4a2233ac87894e407bd5492) · [Smart Wallet](https://preprod.cexplorer.io/tx/ceaa1abf88f4cd9ae5f937b0f89b9e9812f9a86749c7dc5537a90838e1d99b1d)

- The batch locked 60 tADA across three certified schedules and paid a 6 tADA certification fee. [Create batch](https://preprod.cexplorer.io/tx/eaf769e69b0570070205ac0147ad24eb650aed5bcfc9ff7286f44e4433b7908b)
- The beneficiary withdrew 6.666715 tADA from the ready-to-claim schedule. The rest stayed locked in its continuation. [Claim](https://preprod.cexplorer.io/tx/11962aebc582f9d5b0f550950e62e60e7becc25cee7d339a7e6bac0534afb095)
- Two quorum members revoked the contributor schedule. Its beneficiary kept 10.000680 tADA in an irrevocable continuation and 19.999320 tADA returned to the refund address. [Revoke](https://preprod.cexplorer.io/tx/862de5524a68db64e4101c9edc69d6b5851796ca7848b8ef3575fae84d19463c)

The transaction and address indexes can update at different times. If `lineage` has only the batch creation immediately after a confirmed spend, retry after the index updates. For stake script registration, check the latest registration action. Demeter can show `active: false` for a registered script with no delegated stake.

## Browser run with Lace

The same lifecycle, run from the web app (`just frontend`) with one Lace wallet on Preprod. These transactions are not in the deployment record, because the installer did not create them.

- Batch ID `40df9c7aa985a749462a57427f9afe0e26922add4759cc6525999bc95a8d653f`, opened at `/batch/40df9c7aa985a749462a57427f9afe0e26922add4759cc6525999bc95a8d653f` in the app.
- Two 5 tADA schedules to the same wallet, with a 4 tADA fee. [Create](https://preprod.cexplorer.io/tx/abc304b856dd4a5262f55a461dc45069e4053a826597d0838ac7a81b96fed553)
- 2.500304 tADA released from the first schedule. [Claim](https://preprod.cexplorer.io/tx/68392eabf7a2f6063379c0c479c9c56aa35ce96ffbb8176a705a3c1e9826a095)
- The second schedule revoked before its cliff: all 5 tADA returned and nothing was owed. [Revoke](https://preprod.cexplorer.io/tx/c60196453b99278bec12db8538db3c86ca0d15c25549d320d54913d0d37d4e19)
