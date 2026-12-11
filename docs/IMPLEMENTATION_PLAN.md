# Cadence — Complete TDD Implementation Plan (68-Hour Execution)

- **Repository:** `https://github.com/franclarke/cadence` (branch: `main`)
- **Commit #1 (verbatim `cardano-init 0.6.1 --contracts-library -d yaci`):** `177720e896138a35c4d5ad3ca26a54b52b3eadc0`
- **Kickoff Form Deadline:** Thu Dec 10, 2026 — 23:59 UTC (20:59 local)
- **Final Submission & Auto-Fork Deadline:** Sun Dec 13, 2026 — 18:00 UTC (15:00 local)
- **Methodology:** Strict TDD (**Spec → Red Tests → Minimal Green Code → Refactor → Independent Review → Merge to `main`**)

---

## Phase 0 — Environment & Scaffold Alignment (`H+0 → H+4`)

**Goal:** Eliminate every known `cardano-init 0.6.1` mismatch and prove the local build + Yaci DevKit test pipeline works end-to-end before writing custom validators.

### Concrete Tasks
1. **Align `contracts-library-aiken` to `v0.2.0`** in `on-chain/aiken.toml` (matching `@contracts-library/meshjs@0.2.0` in `off-chain/package.json`).
2. **Switch default network to `preprod`** in `.env` (`CARDANO_NETWORK=preprod`) and `off-chain/.env.example` (documenting `BLOCKFROST_API_KEY` / `DEMETER_API_KEY` clearly for judges).
3. **Remove `--passWithNoTests`** from `off-chain/package.json` `"test"` script (`"test": "vitest run"`).
4. **Verify Yaci DevKit runner (Windows + Docker Desktop / WSL2):**
   - Remember `devnet/scripts/devnet-test.sh` runs on Linux x64 / macOS arm64 (which also matches the judges' Linux evaluation server).
   - Install `@bloxbean/yaci-devkit@0.12` inside WSL2 (or verify Docker distribution) and run a baseline `just build` + `CARDANO_INIT_REQUIRE_DEVNET=1 just test` so we know Yaci boots cleanly on this machine.
5. **Preprod Prerequisites (parallel user action):**
   - Ensure Lace/Eternl wallet is on **Preprod** funded with tADA from the official faucet.
   - Generate a Preprod API key (Demeter Blockfrost-R or Blockfrost Preprod) and place it in gitignored `off-chain/.env`.

### Phase 0 Exit Gate (`H+4`)
- `just build` passes with 0 warnings using `contracts-library-aiken v0.2.0`.
- `aiken check` passes on baseline.
- Yaci DevKit boots cleanly and executes `devnet/integration.test.mjs` with `CARDANO_INIT_REQUIRE_DEVNET=1`.

---

## Phase 1 — On-Chain Validators & Property Tests (`H+4 → H+16`)

**Delegate:** Claude Opus 5.5 (`claudeAgent`, `effort: high`) for TDD implementation → **Reviewer:** Codex Sol (`codex`, `gpt-6.2-sol`, `reasoningEffort: high`) for adversarial security audit.

### Files to Create / Replace
- Replace `on-chain/validators/giftcard.ak` and `on-chain/lib/helpers.ak` (remove worked example completely once Cadence is green!).
- Create `on-chain/lib/cadence_types.ak`: `CadenceParams`, `ProtocolSettings`, `CadenceDatum`, `CadenceRedeemer`, `BatchCertRedeemer`, `BatchReceiptDatum`, plus pure helper `compute_frozen_bundle(vesting, input_val, start, cliff, end, upper_now)` and `is_clean_output(out, vesting)`.
- Update `on-chain/lib/protocol_settings.ak`: decode `ProtocolSettings { params: CadenceParams }` via `get_settings_datum` and validate `params.fee_per_schedule_lovelace >= 0`.
- Create `on-chain/validators/cadence_vesting.ak`: `Claim`, `Cancel`, `Revoke` following [`spec/cadence.md`](../spec/cadence.md) §5.1.
- Create `on-chain/validators/batch_cert.ak`: `CertifyBatch` minting policy following [`spec/cadence.md`](../spec/cadence.md) §5.2.
- Create comprehensive TDD test files (matching `ContractsLibrary`'s `*.test.ak` convention):
  - `on-chain/lib/cadence_types.test.ak` (unit + `aiken/fuzz` property tests for `compute_frozen_bundle`: conservation `owed + refunded == input_qty`, monotonicity in `upper_now`, zero underflow after arbitrary partial claims, strict ascending order preservation).
  - `on-chain/validators/cadence_vesting.test.ak` (positive + negative `fail` tests covering invariants **S1–S8, S11, S12**).
  - `on-chain/validators/batch_cert.test.ak` (positive + negative `fail` tests covering invariants **S9, S10**, multi-schedule batch of 1, 3, and 10 schedules, ADA + native token bundles, fee exactness, pause rejection).

### TDD Sequence (Red → Green)
1. Write all unit + property + negative `fail` tests for `cadence_types`, `cadence_vesting`, and `batch_cert` first → confirm compilation / expected red failures.
2. Implement `cadence_types.ak`, `protocol_settings.ak`, `cadence_vesting.ak`, `batch_cert.ak` cleanly.
3. Run `just build-on-chain && aiken check` → 100% green, 0 compiler warnings.
4. **Independent Security Review #1 (`gpt-6.2-sol`):** Audit every line of `on-chain/` against [`spec/cadence.md`](../spec/cadence.md) trying to steal vested funds, bypass fees, or cause double satisfaction / permanent locks. Fix all findings before Phase 2.

### Phase 1 Exit Gate (`H+16`)
- `blueprint/plutus.json` contains ONLY `cadence_vesting` and `batch_cert` (no leftover `giftcard`).
- `aiken check` passes **100%** (unit + property + all 12 security negative tests).
- Independent security audit signed off with zero Critical/High open issues.

---

## Phase 2 — Off-Chain MeshJS Library, Smart Wallet & Yaci E2E (`H+16 → H+28`)

**Delegate:** Claude Opus 5.5 (`claudeAgent`, `effort: high`) for TDD builders & tests → **Reviewer:** Codex Sol (`codex`, `gpt-6.2-sol`, `reasoningEffort: high`) for integration & codec review.

### Files to Create / Update
- `off-chain/src/settings.ts` & `off-chain/src/settings.test.ts`: upgrade `ProtocolSettings` codec from single `Bool` to `CadenceParams { paused, feePerScheduleLovelace, treasuryAddress }` wrapped in `Constr 0 [_]`; add exact CBOR parity vector test against Aiken!
- `off-chain/src/cadence.ts` & `off-chain/src/cadence.test.ts`:
  - `CadenceContract` class (zero Node-only imports so browser frontend imports it directly!):
    - `createCertifiedBatch(schedules, opts)` — validates client-side, chunks if needed, attaches `Settings` ref input, mints `BatchCert`, pays flat fee, returns `{ built, batchId, scheduleSpecs }`.
    - `claimSchedule(utxo, opts)` — builds `Claim` tx (partial or full after `end_time`), preserves clean continuation verbatim.
    - `revokeSchedule(utxo, opts)` — builds `Revoke` tx with finite `upper_bound`, computes exact `owed_i` per asset, builds frozen continuation if any `owed_i > 0`, supports both single-key revoker AND **`Smart Wallet` `withdraw-0` revoker**!
    - `cancelSchedule(utxo, opts)` — builds post-`recovery_time` `Cancel` tx.
    - `fetchBatchLineage(provider, batchId)` — verifies on-chain lineage from the `BatchCert` mint tx to live/spent schedule UTxOs (for the public unlock calendar!).
    - `buildAdversarialTx(...)` helpers — deterministic invalid tx builders used by Yaci E2E negative tests to prove on-chain rejection.
- `off-chain/src/smart-wallet.ts`: clean wrapper around `@contracts-library/meshjs` `Smart Wallet` (`launchSmartWallet`, `registerStakeCredential`, `spendWithQuorum`, `authorizeWithdraw0`) so an organizational 2-of-3 Smart Wallet acts as `locker` / `revoker`.
- `off-chain/src/cadence.integration.test.ts`: **Mandatory Yaci DevKit E2E suite** testing real on-chain transactions:
  1. Launch `Settings` (`paused=false`, `fee=2 ADA`, `treasury`).
  2. Create certified batch of 3 schedules (Irrevocable Investor w/ cliff, Revocable Contributor w/ cliff, USDM/mock-token stream) → confirm `BatchCert` NFT, exact fee paid to treasury, and `fetchBatchLineage` returns `certified: true`.
  3. **Negative E2E:** Claim before `cliff_time` → **rejected on-chain**.
  4. Advance time past `cliff_time` → Alice performs **partial `Claim`** → verify balances & untouched continuing UTxO.
  5. **Pro-rata `Revoke` after partial claim** (authorized by **2-of-3 `Smart Wallet`**) → verify Alice's frozen continuation holds exact `owed = input_qty - unvested`, unvested returns to treasury, and Alice later claims 100% of her frozen continuation!
  6. **Negative E2E:** Revoke an irrevocable schedule (`revoker = None`) → **rejected on-chain**.
  7. **Negative E2E:** Pause protocol via `Settings` → new `createCertifiedBatch` **rejected**, while Alice's `Claim` on an existing schedule **STILL SUCCEEDS**!
  8. **Negative E2E:** Underfunded schedule / dodged fee / stolen `recovery_time` → **rejected on-chain**.
  9. **Cancel** after `recovery_time` → locker recovers unclaimed remainder.
  10. **Batch size & ex-units benchmark:** Measure real CPU/memory/tx-size for a batch of 10 and 20 schedules in Yaci.

### Phase 2 Exit Gate (`H+28`)
- `CARDANO_INIT_REQUIRE_DEVNET=1 just test` passes **100%** from clean checkout (Aiken + Vitest unit + full Yaci E2E suite, zero skips!).
- **Independent Security Review #2 (`gpt-6.2-sol`)** passes on off-chain builders, CBOR codecs, and E2E assertions.

---

## Phase 3 — Preprod Deployment & Smart Wallet Registration (`H+28 → H+42`)

**Owner:** GPT 6.2 Sol (orchestration and Preprod execution), with Claude Opus 5.5 (implementation) and the configured Preprod wallet and API key.

**Delivered:** The public demo has seven confirmed Preprod transactions. See the [runbook and explorer links](PREPROD.md) and the [deployment record](../off-chain/deployments/preprod.json).

### Concrete Tasks
1. **Deploy `Settings`** on Preprod (`paused=false`, `fee_per_schedule_lovelace=2_000_000`, `treasury_address`). Record tx hash & deployment config in `off-chain/deployments/preprod.json`.
2. **Deploy & Register 2-of-3 `Smart Wallet`** on Preprod:
   - Launch Smart Wallet instance.
   - **Register its stake credential on Preprod** (Conway deposit + tx) right away so `withdraw-0` revocation works live without Day-3 surprises!
3. **Seed Public Demo Batch on Preprod (`preprod-demo-batch`):**
   - Mint a real certified batch of 3 schedules on Preprod (e.g. Investor w/ cliff, Contributor revoked mid-schedule showing real pro-rata frozen continuation tx, Ready-to-claim schedule past cliff).
   - Execute 1 real `Claim` and 1 real `Revoke` on Preprod and record every verified **Cardanoscan / Cexplorer Preprod tx hash**.
4. **Verify clean CLI operations against Preprod:** `just -f off-chain/Justfile status` reads live `Settings` + live batch lineage via Demeter / Blockfrost Preprod API key.

### Phase 3 Exit Gate (`H+42`)
- `off-chain/deployments/preprod.json` committed with live Preprod script hashes, `Settings` ref, `Smart Wallet` ref, and confirmed Preprod tx hashes for Create Batch, Claim, and Revoke.

---

## Phase 4 — Functional Preprod Web Frontend (`H+42 → H+56`)

**Owner:** Orchestrator (UI/UX and MeshJS CIP-30 integration).

### Design & UX Standards
- Clean, neutral financial-tool UI (light-mode default, cool slate/white palette, crisp monospace hashes/dates, zero demo clutter in chrome, full responsive layout).
- Zero Node-only imports in browser bundle (imports pure `cadence-off-chain` library built in Phase 2).
  - `cadence-off-chain`'s root entry has no `node:*` imports, but `@meshsdk/core` still needs the standard browser polyfills for `crypto`, `stream`, `events` and `buffer` (e.g. `vite-plugin-node-polyfills`).
  - Add a browser-bundle smoke check (production build that imports `CadenceContract` and derives the script hashes) before the Phase 4 exit gate.
- Works with **ONE judge wallet (Lace or Eternl on Preprod)** AND displays verified Preprod data even before connecting a wallet.
- Expose **`just frontend`** recipe in root `Justfile` + `frontend/.env.example` (single `NEXT_PUBLIC_BLOCKFROST_API_KEY` or `VITE_BLOCKFROST_API_KEY` supporting both standard Blockfrost Preprod and Demeter Blockfrost-R!).
  - As built: the key (`DEMETER_API_KEY`, `BLOCKFROST_API_KEY` or `VITE_BLOCKFROST_API_KEY`) is read only by the Vite dev/preview server, which proxies a fixed allow-list of Preprod routes at same-origin `/api/preprod/`; `envPrefix` is `CADENCE_PUBLIC_`, so no key is inlined into the bundle (see `frontend/README.md`).

### Exact 4 Views (Matching the 90-Second Judge Demo)
1. **Public Unlock Calendar & Lineage Audit (`/batch/[batchId]` — default landing view shows our live Preprod demo batch):**
   - Verifies `BatchCert` NFT mint tx lineage directly against Preprod.
   - Displays total locked vs vested vs claimed, unlock timeline bar, explicit `cliff_time` & `recovery_time` badges, `revocable` status badge, and clickable Preprod explorer links for every tx.
   - CSV export of unlock schedule.
2. **Create Certified Batch (`/create`):**
   - Presets (*Team Grant w/ Cliff + Revocable*, *Investor Lockup Irrevocable*, *Contractor Vesting*, or CSV upload) + 1-click **"Judge Quick Demo (2 Schedules to My Wallet)"** pre-filling 1 short-cliff ready schedule + 1 future-cliff revocable schedule so any judge with 1 Lace/Eternl wallet runs the entire lifecycle in 2 minutes!
   - Displays live flat fee read directly from on-chain `Settings` UTxO before signing.
3. **My Schedules — Claim & Fair Revoke (`/manage`):**
   - Lists schedules where connected wallet is `beneficiary` or `revoker`/`locker`.
   - **`Claim` button:** Disabled before `cliff_time` with live countdown; shows exact claimable amount and executes real Preprod `Claim` tx.
   - **`Revoke` button:** Shows live split preview (*Beneficiary keeps X already-vested → frozen irrevocable UTxO; Treasury recovers Y unvested*) and executes real Preprod `Revoke` tx.
   - Explicit notice of `recovery_time` semantics before signing.
4. **Protocol & Audit Status (`/audit`):**
   - Shows pinned `ContractsLibrary v0.2.0` hashes, live `Settings` state, links to the 3 Audit Issue #93 protections (`COLD-02`, `CREA-01`, `CREA-02`), and links to our Aiken property test suite & real Preprod txs.

### Phase 4 Exit Gate (`H+56`)
- `just frontend` boots in one command with a Preprod API key.
- Tested end-to-end with a real Lace/Eternl Preprod wallet (create batch → claim → revoke → inspect explorer links) and verified on desktop & mobile widths.

Passed. The app was verified with live Preprod data on desktop and at 375 px. A Lace wallet signed the [batch creation](https://preprod.cexplorer.io/tx/abc304b856dd4a5262f55a461dc45069e4053a826597d0838ac7a81b96fed553), [partial claim](https://preprod.cexplorer.io/tx/68392eabf7a2f6063379c0c479c9c56aa35ce96ffbb8176a705a3c1e9826a095), and [pre-cliff revoke](https://preprod.cexplorer.io/tx/c60196453b99278bec12db8538db3c86ca0d15c25549d320d54913d0d37d4e19). Preprod confirmed all three transactions. The claim released 2.500304 tADA before the network fee and left 2.499696 tADA in the contract. The revoke returned all 5 tADA before the cliff and left no continuation. The lineage check traced both operations to the certified batch.

---

## Phase 5 — Hardening, Upstream Spec Draft & Clean-Clone Rehearsal (`H+56 → H+64`)

1. Write **`docs/UPSTREAM_CLIFF_PROPOSAL.md`**: crisp upstream-style additive specification for adding optional `cliff` support to `input-output-hk/contracts-library` (not submitted as an external PR during hackathon — cleanly bundled in our repo for judges).
2. **Final Independent Security & Code Audit (`gpt-6.2-sol`):** full diff review of `on-chain/`, `off-chain/`, and `frontend/` checking for zero hardcoded secrets, zero leftover `giftcard` artifacts, zero AI slop, and 100% invariant coverage.
3. **Clean-Clone Rehearsal:** Clone `https://github.com/franclarke/cadence` into a fresh empty folder, run:
   - `just build`
   - `CARDANO_INIT_REQUIRE_DEVNET=1 just test`
   - `just frontend` (with only `.env.example` filled in)
   Confirm **zero errors, zero skipped tests, zero missing env docs**.

### Phase 5 Exit Gate (`H+64`)

Passed. The cliff proposal is in [`docs/UPSTREAM_CLIFF_PROPOSAL.md`](UPSTREAM_CLIFF_PROPOSAL.md). Two independent review rounds covered `on-chain/`, `off-chain/` and `frontend/`. They found four signing and lineage risks, fixed in `aba77a6` and `deacb15`:

- An invalid `revocable` value in an imported CSV could become an irrevocable schedule. The importer now rejects the whole file.
- Editing the draft or switching wallets could leave a transaction with the old terms ready to sign. The review now shows each schedule's terms and requires a rebuild.
- An unconfirmed submission could be rebuilt while it could still land. It is now released only when Preprod shows the validity bound passed or another transaction spent a required input.
- Lineage accepted a spender without positive script-validity evidence. It now requires `valid_contract: true` (Blockfrost) or `invalid: false` (Yaci).

The rehearsal cloned `main` from GitHub into an empty folder and fast-forwarded it to the release candidate `deacb15`. Results:

- `just build`: 0 errors, 0 warnings.
- `CARDANO_INIT_REQUIRE_DEVNET=1 just test`: 149 Aiken tests (135 unit, 14 property), 187 off-chain and 36 frontend unit tests, the bundle smoke, and 16 Yaci integration tests. None failed or was skipped.
- `just frontend` with one provider key in `frontend/.env.local`, as in `frontend/.env.example`: all five routes loaded cold at 1440 px and 375 px with no browser errors, and the batch page traced the Phase 4 claim and revoke to the certified batch.

---

## Phase 6 — Human-First README & Final Submission (`H+64 → H+68`)

1. Write final **`README.md`** strictly for humans (short sentences, zero buzzwords, zero emojis/slop, every claim linked to an actual file or Preprod tx hash):
   - 1-sentence pitch + business model (Streamflow comparable + flat ADA certification fee via `Settings` + Pro SaaS).
   - How Cadence extends `ContractsLibrary v0.2.0` (`cliff` additive change + closing Audit Issue #93 `COLD-02`/`CREA-01`/`CREA-02` + `Smart Wallet` + `Settings`).
   - Exact 5-minute runbook (`just build`, `just test`, `just frontend`).
   - Contract table (our 2 scripts vs `ContractsLibrary` modules) + honest trust model & limitations (`recovery_time`, lineage verification, `v0.2.0` pre-release disclaimer).
   - Live Preprod deployment table (script hashes + explorer tx links).
2. Push final verified commit to **`main`** before **Sun Dec 13, 14:30 local (17:30 UTC)** (30 min safety buffer before the 18:00 UTC auto-fork!).
3. Submit **Final Form** with repo URL and final commit SHA on `main`.

---

## Scope-Cut Guardrails (If Behind Schedule)

Cut strictly in this order — **NEVER cut Phase 1 Revoke security tests, Yaci E2E, or clean `just build`/`just test`/`just frontend`**:

1. **First cut (if behind at H+48):** CSV bulk upload in frontend (keep form + 1-click Judge 2-Schedule preset).
2. **Second cut (if behind at H+44):** Live Preprod UI button for 2-of-3 `Smart Wallet` signing (keep full 2-of-3 `Smart Wallet` revocation proven in Yaci E2E + Preprod CLI script with confirmed tx hash linked in `/audit`!).
3. **Third cut (if `Settings` codec causes unexpected snag at H+24):** Fall back to immutable `fee_per_schedule_lovelace` + `treasury_address` parameters in `batch_cert` while keeping `Settings` for `paused` exactly as scaffolded.
4. **Never cut:** `cadence_vesting` (`Claim` w/ cliff + `Cancel` + `Revoke` w/ all 6 fixes), `batch_cert` (Issue #93 lock certification), `aiken check` property & negative tests, Yaci E2E tests, live Preprod demo batch, and 1-wallet `just frontend`.
