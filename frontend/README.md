# Cadence frontend

The Preprod web app for Cadence: a public unlock calendar for certified batches, batch creation, and claim, revoke and cancel with a CIP-30 wallet (Lace or Eternl).

```bash
cp frontend/.env.example frontend/.env.local   # fill in one Preprod key
just frontend                                   # http://localhost:5173
just frontend --port 5300                       # extra arguments go to Vite
```

`just frontend` installs the pinned dependencies when needed, builds the blueprint if it is missing, builds `../off-chain`, and starts Vite. Without a key the app still opens: it shows the recorded demo batch from `off-chain/deployments/preprod.json`, marked unverified.

If Windows reports `listen EACCES` near port 5173, check `netsh interface ipv4 show excludedportrange protocol=tcp` and choose an available port outside the listed ranges.

## Pages

| Route | What it shows |
| :--- | :--- |
| `/`, `/batch/:batchId` | The batch's lineage, verified from its `BatchCert` mint, with locked, vested-unclaimed and claimed totals per unit. Also an unlock timeline per schedule, a history with explorer links, a receipt panel with script checks and the live fee, and a CSV export of the unlock calendar (UTC). `/` shows the Preprod demo batch. |
| `/create` | Three presets, CSV import, and a quick demo: two schedules to your own wallet, one past its cliff and one revocable with a future cliff. Shows the live fee from `Settings` and a preview of the built transaction before you sign. |
| `/manage` | Schedules where the connected wallet is the beneficiary, locker or revoker. From here you can claim, revoke with a key revoker (with an exact preview of the frozen and refunded amounts), or cancel after `recovery_time`. A quorum (2-of-3) revoker is shown but not signed here: see `docs/PREPROD.md`. |
| `/audit` | Derived versus deployed script hashes, live `Settings` and `WalletConfig`, the Issue #93 protections, the evidence transactions and the trust model. |

## Chain access and keys

The browser never holds a provider key. The dev and preview servers (`server/`) mount a same-origin proxy at `/api/preprod/`. It forwards a fixed list of Preprod routes to one fixed upstream and adds the key there:

- reads: blocks, protocol parameters, address UTxOs and transactions, transactions, assets and scripts;
- `utils/txs/evaluate` and `tx/submit`.

The proxy refuses everything else:

- any other route;
- any other query parameter;
- cross-site requests and foreign `Host` headers;
- request bodies over 32 KB on submit and 512 KB on evaluate.

The upstream cannot be chosen by a request, and an upstream error never echoes its URL.

`GET /api/cadence/status` reports whether a key is configured. It never returns the key.

The key comes from one of these variables, read in this order:

1. `DEMETER_API_KEY`
2. `BLOCKFROST_API_KEY`
3. `VITE_BLOCKFROST_API_KEY` (a `preprod…` value counts as a Blockfrost project id; anything else is used as a Demeter key)

The server reads them from the process environment, then `frontend/.env.local`, then `frontend/.env`. The root `.env` only contributes `CARDANO_NETWORK`, which must be `preprod` or blank. `MNEMONIC` is never read.

Vite's `envPrefix` is `CADENCE_PUBLIC_`, so no key is ever inlined into the client, `VITE_BLOCKFROST_API_KEY` included. The proxy only runs under `vite` and `vite preview`, so a static host serving `dist/` alone shows the unverified recorded demo.

The CIP-30 network id cannot tell Preview from Preprod. So the app builds, evaluates and submits every transaction through the Preprod proxy, and before signing it checks that every wallet input exists unspent on Preprod.

If the provider loses the submission response, the page keeps the hash and lets you check confirmation or resend the same signed transaction. Keep the page open while checking the result. My schedules refreshes after Preprod confirms the transaction and keeps its explorer link visible.

## Checks

```bash
just -f frontend/Justfile test    # unit tests + bundle smoke
just -f frontend/Justfile smoke   # bundle smoke only
just -f frontend/Justfile build   # tsc + production build into dist/
```

The bundle smoke check (`scripts/bundle-smoke.mjs`) does two things:

1. It builds `dist/` with sentinel keys and a sentinel mnemonic in the environment, then fails if any of them, or an import of a Node built-in, reaches the bundle.
2. It bundles the app's chain module for the browser, runs it, and requires all seven derived script identities to match `deployments/preprod.json`.

The build warns that `vm` is externalized for `asn1.js`. That library falls back when `vm` is missing, so the warning is expected.
