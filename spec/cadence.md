# Cadence Protocol Specification

> Human-readable specification of **Cadence**: cliff-capable, opt-in pro-rata revocable token vesting with on-chain batch lock certification, built as an additive extension over IOG / AlwaysTrue's [`contracts-library`](https://github.com/input-output-hk/contracts-library) (`v0.2.0`).

---

## 1. Overview & Motivation

`contracts-library` (`v0.2.0`) ships `vesting/linear.ak`, whose official specification explicitly notes two design boundaries:

1. *"Schedule: Pure linear, no cliff. A cliff might be a future, additive change."*
2. *"Nothing on-chain checks a lock"* (Audit Issue #93: `COLD-02`, `CREA-01`, `CREA-02` — malformed schedules or underfunded locks are left to off-chain builders, and `Cancel` only runs after `recovery_time`, sweeping all remaining funds including already-vested unclaimed tokens).

**Cadence** closes both gaps cleanly on-chain without forking `contracts-library`:

- **Additive Cliff:** wraps `VestingDatum` inside `CadenceDatum` and guards `Claim` with `now_lower >= cliff_time`, then calls unmodified `contracts_library/vesting/linear.validate_claim`.
- **Opt-In Fair Pro-Rata Revocation (`Revoke`):** allows a configured `revoker: Option<Credential>` (for example, an organizational **2-of-3 quorum** through the `quorum_auth` withdraw-0 script, which reads the `contracts-library` `Smart Wallet` `WalletConfig`) to halt unvested emissions mid-schedule while **freezing 100% of already-vested unclaimed tokens** in an irrevocable continuation for the beneficiary. Irrevocable investor/TGE grants simply set `revoker = None`.
- **On-Chain Batch Lock Certification (`batch_cert`):** mints a unique one-shot `BatchCert` NFT while enforcing on-chain that every vesting UTxO in the batch is well-formed, strictly ordered, fully funded (`qty >= total`), uses inline datums, and pays the protocol's flat ADA certification fee read from `contracts-library` **`Settings`** (`settings_typed`).

---

## 2. Actors

| Actor | Role |
| :--- | :--- |
| **Sponsor / Locker** | Funds one or more vesting schedules in a certified batch. Can be a single key or an organizational M-of-N quorum (`Script(quorum_auth_hash)`, §5.3). Holds post-`recovery_time` `Cancel` authority. |
| **Beneficiary** | Receives vested assets via `Claim` at any time on or after `cliff_time`. Can perform partial claims or full claim after `end_time`. |
| **Revoker** *(optional)* | Credential specified in `CadenceDatum.revoker`. If `Some(cred)`, may execute `Revoke` strictly before `end_time`, returning only unvested assets while preserving 100% of vested unclaimed assets for the beneficiary. If `None`, the schedule is irrevocable until `recovery_time`. |
| **Protocol Admin** | Owns the `contracts-library` **`Settings`** (`settings_typed`) UTxO that governs `paused` (for new batch creation only), `fee_per_schedule_lovelace`, and `treasury_address`. |
| **Public Auditor** | Any user/investor verifying a batch's public unlock calendar and funding lineage via `batch_id` (no wallet required). |

---

## 3. Assets

1. **Vested Assets (`List<VestedAsset>`):** ADA and/or any Cardano native tokens listed in strictly ascending `(policy_id, asset_name)` byte-wise order (`linear.bundle_well_formed`).
2. **`BatchCert` NFT:**
   - Policy ID: hash of `batch_cert(cadence_vesting_hash, settings_policy, settings_token_name)`.
   - Asset Name: `batch_id = blake2b_256(cbor(seed_utxo_ref))` (32 bytes, globally unique per batch).
   - Quantity: exactly `+1` minted on batch creation, locked in a dedicated public **Batch Receipt output** (NOT inside any vesting UTxO, preserving `linear.ak`'s `is_clean` invariant).

---

## 4. On-Chain Data Types

### 4.1 `CadenceSettings` (stored in `contracts-library` `Settings` `current` field)

`settings_typed` requires `current` to encode as a single-field constructor `Constr(0, [_])`:

```aiken
pub type CadenceParams {
  paused: Bool,
  fee_per_schedule_lovelace: Int,
  treasury_address: Address,
}

pub type ProtocolSettings {
  params: CadenceParams,
}
```

- Setting `paused = True` halts **new** `batch_cert` mints only. Existing beneficiaries can **always** `Claim` their vested assets regardless of `paused`.
- Range checks enforced on read: `fee_per_schedule_lovelace >= 0`.

### 4.2 `CadenceDatum` (inline datum on `cadence_vesting` UTxOs)

```aiken
pub type CadenceDatum {
  base: VestingDatum,          // unmodified contracts_library/vesting/types.VestingDatum
  cliff_time: Int,             // POSIX ms; must satisfy base.start_time <= cliff_time < base.end_time
  revoker: Option<Credential>, // None = irrevocable; Some(cred) = opt-in pro-rata revoker
  batch_id: ByteArray,         // 32-byte BatchCert asset name (or empty for uncertified direct locks)
}
```

> **Why `base: VestingDatum` composes unmodified `linear.validate_claim`:**
> `linear.remainders_preserved` compares `output.datum == own_input.datum` on raw `Datum` data. Passing `datum.base` to `linear.validate_claim(datum.base, own_input, tx)` automatically forces every continuing output on `Claim` to reproduce the entire `CadenceDatum` verbatim (including `cliff_time`, `revoker`, and `batch_id`).

### 4.3 `CadenceRedeemer`

```aiken
pub type CadenceRedeemer {
  Claim
  Cancel
  Revoke
}
```

### 4.4 `BatchCertRedeemer` & `BatchReceiptDatum`

```aiken
pub type BatchCertRedeemer {
  CertifyBatch { seed_ref: OutputReference }
}

pub type BatchReceiptDatum {
  batch_id: ByteArray,
  schedule_count: Int,
  creator: Credential,
}
```

---

## 5. Validators & Rules

### 5.1 `cadence_vesting` (spending validator)

Parameters: none (stateless logic, identical deployment ergonomy to `linear_vesting`).

#### Branch 1: `Claim`
1. `expect datum.base.start_time <= datum.cliff_time`
2. `expect datum.cliff_time < datum.base.end_time`
3. `expect Finite(now_lower) = tx.validity_range.lower_bound.bound_type`
4. `expect now_lower >= datum.cliff_time`
5. Delegate completely to unmodified **`linear.validate_claim(datum.base, own_input, tx)`** (which checks beneficiary authorization, `start < end`, `bundle_well_formed`, `InlineDatum`, `k`-instance preservation, `is_clean`, and per-asset remainders `total - linear.vested_quantity(total, start, end, now_lower)`).

#### Branch 2: `Cancel`
1. Delegate completely to unmodified **`linear.validate_cancel(datum.base, tx)`** (which checks `locker` authorization, `start < end < recovery_time`, and `is_entirely_after(validity_range, recovery_time)`).

> **Important Semantics (inherited verbatim from `linear.ak` CAUTION):** Once `recovery_time` has passed, `Cancel` lets `locker` recover all remaining unclaimed funds in the UTxO, including already-vested unclaimed tokens. The exact safety guarantee is: **the locker and revoker have zero power over already-vested funds strictly before `recovery_time`.** The UI displays `recovery_time` prominently on every schedule.

#### Branch 3: `Revoke`
1. **Opt-in authorization:** `expect Some(revoker_cred) = datum.revoker`, and `expect authorization.is_authorized(revoker_cred, tx.extra_signatories, tx.withdrawals)`.
2. **Schedule & bundle sanity:**
   - `expect datum.base.start_time <= datum.cliff_time`
   - `expect datum.cliff_time < datum.base.end_time`
   - `expect datum.base.end_time < datum.base.recovery_time`
   - `expect linear.bundle_well_formed(datum.base.vesting)`
   - `expect InlineDatum(_) = own_input.datum`
3. **Single-script-input guard (anti double-satisfaction):**
   - Count all transaction inputs whose `output.address.payment_credential == own_input.address.payment_credential`.
   - `expect script_input_count == 1` (prevents revoking two identical schedules in one transaction and satisfying both with a single frozen continuation!).
4. **Pessimistic time bound (fair to beneficiary) + anti-`COLD-02`:**
   - `expect Finite(upper_now) = tx.validity_range.upper_bound.bound_type`
   - `expect upper_now < datum.base.end_time` (if `upper_now >= end_time`, unvested is 0 anyway; forbidding it guarantees `frozen.end_time < base.recovery_time` so `Cancel` after `recovery_time` never deadlocks).
5. **Exact per-asset owed calculation (handles prior partial claims!):**
   - For each `asset` in `datum.base.vesting`:
     - `vested_i = if upper_now < datum.cliff_time { 0 } else { linear.vested_quantity(asset.total, datum.base.start_time, datum.base.end_time, upper_now) }`
     - `unvested_i = asset.total - vested_i`
     - `input_qty_i = assets.quantity_of(own_input.value, asset.policy, asset.name)`
     - `owed_i = if input_qty_i > unvested_i { input_qty_i - unvested_i } else { 0 }`
   - Build `frozen_vesting = filter_map(datum.base.vesting, owed_i > 0 -> VestedAsset { policy, name, total: owed_i })`. (Filtering preserves strict ascending `(policy, name)` order, so `bundle_well_formed(frozen_vesting)` holds automatically.)
6. **Frozen continuation check (unambiguous 1-to-1 lineage):**
   - Let `script_outputs` = all outputs in `tx.outputs` whose `address.payment_credential == own_input.address.payment_credential`.
   - **Case A (`frozen_vesting == []`):** All `owed_i == 0` (revoked before cliff, or beneficiary already claimed 100% of vested funds). Require `script_outputs == []` (no stray schedule outputs may be created); the revoker may reclaim all remaining assets.
   - **Case B (`frozen_vesting != []`):** Require **exactly 1 output** `[out] = script_outputs` satisfying ALL of:
     - `out.address == own_input.address` (exact payment **and** stake credential),
     - `out.reference_script == None`,
     - `out.datum == InlineDatum(expected_frozen_datum)` where:
       - `expected_frozen_datum.base.beneficiary == datum.base.beneficiary`,
       - `expected_frozen_datum.base.locker == datum.base.locker`,
       - `expected_frozen_datum.base.recovery_time == datum.base.recovery_time`,
       - `expected_frozen_datum.base.start_time == datum.base.start_time`,
       - `expected_frozen_datum.base.end_time == max(datum.cliff_time + 1, upper_now)` (preserves `start <= cliff < end < recovery_time`, never pulls forward the original cliff, and reaches 100% claimable once `lower_bound >= frozen.end_time`),
       - `expected_frozen_datum.base.vesting == frozen_vesting`,
       - `expected_frozen_datum.cliff_time == datum.cliff_time` (preserves original cliff!),
       - `expected_frozen_datum.revoker == None` (cannot be revoked a second time!),
       - `expected_frozen_datum.batch_id == datum.batch_id`,
     - `is_clean(out, frozen_vesting)` (only ADA and assets in `frozen_vesting`),
     - For every `asset` in `frozen_vesting`: `assets.quantity_of(out.value, asset.policy, asset.name) >= asset.total`.

> **Min-ADA Note on `Revoke`:** If a native token (e.g. USDM) is vested and ADA is unlisted, the revoker supplies any required min-ADA for the frozen continuation output. If ADA itself is vested and `owed_ada < min_utxo_ada`, the revoker tops up the min-ADA floor (the beneficiary receives that dust difference on final claim). This behavior is explicitly tested and documented.

---

### 5.2 `batch_cert` (minting policy)

Parameters:
- `cadence_vesting_hash: ByteArray` (payment script hash of `cadence_vesting`)
- `settings_policy: PolicyId` (NFT policy of `contracts-library` `Settings`)
- `settings_token_name: AssetName` (`"settings"`)

Redeemer: `CertifyBatch { seed_ref: OutputReference }`

Rules:
1. **One-shot uniqueness:** `seed_ref` MUST appear in `tx.inputs`.
2. **Canonical token name & mint quantity:**
   - `batch_id = blake2b_256(cbor.serialise(seed_ref))`.
   - Under `own_policy_id`, minted tokens MUST be **exactly `[(batch_id, +1)]`** (no burning, no extra tokens).
3. **Read `Settings` reference input:**
   - `ProtocolSettings { params } = protocol_settings.read(tx, settings_policy, settings_token_name)`.
   - `expect !params.paused` (creation paused if admin paused protocol).
   - `expect params.fee_per_schedule_lovelace >= 0`.
4. **Validate ALL vesting outputs in `tx.outputs`:**
   - Let `schedule_outputs` = all outputs in `tx.outputs` whose `address.payment_credential == Script(cadence_vesting_hash)`.
   - `expect list.length(schedule_outputs) >= 1` (`N >= 1`).
   - For EVERY `out` in `schedule_outputs`:
     - `expect out.reference_script == None`,
     - `expect InlineDatum(raw) = out.datum`,
     - `expect d: CadenceDatum = raw`,
     - `expect d.batch_id == batch_id`,
     - **Closes `COLD-02`:** `expect d.base.start_time <= d.cliff_time && d.cliff_time < d.base.end_time && d.base.end_time < d.base.recovery_time`, AND every credential (`beneficiary`, `locker`, optional `revoker`, and `creator` on the receipt) MUST have a valid 28-byte hash and MUST NOT be `Script(cadence_vesting_hash)` or `Script(own_policy_id)` (neither exposes a withdraw handler).
     - **Closes `CREA-01`:** `expect list.length(d.base.vesting) >= 1 && linear.bundle_well_formed(d.base.vesting)` and every `asset.total > 0`,
     - **Closes `CREA-02`:** `expect is_clean(out, d.base.vesting)` (which also enforces `out.reference_script == None`) AND for every `asset` in `d.base.vesting`: `assets.quantity_of(out.value, asset.policy, asset.name) >= asset.total`.
5. **Validate `BatchCert` receipt output:**
   - Exactly 1 output in `tx.outputs` holds `(own_policy_id, batch_id, 1)`, and its `address.payment_credential != Script(cadence_vesting_hash)` (guaranteeing `BatchCert` is NEVER placed inside a vesting UTxO!).
   - That output carries `InlineDatum(BatchReceiptDatum { batch_id, schedule_count: N, creator })` where `authorization.is_authorized(creator, tx.extra_signatories, tx.withdrawals)`.
6. **Collect exact protocol fee (anti-double-counting):**
   - `required_fee = N * params.fee_per_schedule_lovelace`.
   - If `required_fee > 0`: require total lovelace sent to `params.treasury_address` across `tx.outputs` — strictly excluding any `cadence_vesting` output and any output carrying the `BatchCert` NFT `(own_policy_id, batch_id)` — is `>= required_fee`.

### 5.3 `quorum_auth` (withdraw-0 + publish credential)

Parameters:
- `settings_policy: PolicyId` (NFT policy of the plain `contracts-library` `settings` instance holding the Smart Wallet's `WalletConfig { members, threshold }`)
- `settings_token_name: AssetName` (`"settings"`)

A Cadence credential (`revoker`, `locker` or batch `creator`) set to `Script(quorum_auth_hash)` is satisfied by a withdraw-0 of `quorum_auth` in the same transaction (`authorization.is_authorized`).

Rules:
1. **`withdraw`:** `checks.signed_m_of_n(tx, settings_policy, settings_token_name)`: the `WalletConfig` Settings UTxO MUST be a **reference input**, `0 < threshold <= unique(members)`, and at least `threshold` distinct members appear in `tx.extra_signatories` (a duplicated signature counts once; non-members are ignored).
2. **`publish`:**
   - `RegisterCredential` → `True` (the one-time Conway registration that the withdraw-0 convention needs; the payer funds the stake deposit).
   - `UnregisterCredential` → `checks.signed_m_of_n(...)` (only the quorum can deregister and so disable the credential).
   - Any other certificate (delegation, pool, governance) → `False`.
3. **Any other purpose** (`spend`, `mint`, `vote`, `propose`) → `fail`.

**Governance of the quorum rules (no single-key control).** `quorum_auth` is only as strong as the `WalletConfig` it reads, so the instance holding it, and the Smart Wallet, are governed by the quorum itself, never by one key:
- The governance credential is `Script(hash(atLeast(threshold, [sig(m) for m in sorted(unique(members))])))`: a deterministic M-of-N **native script** derived from the same `WalletConfig` (`quorumGovernanceCredential`); every member must be a 28-byte key hash and `0 < threshold <= unique(members)`.
- The `WalletConfig` `settings` instance sets `proposeAuth = applyAuth = ` that credential. `SettingsParams` are compile-time parameters of the settings script, so the governance credential is **immutable on-chain**: no `propose`, `apply` or `close` (NFT burn) of the quorum rules succeeds without `threshold` member signatures. The Smart Wallet's `admin` (mint, `UpdatePermissions`, `Close`) defaults to the same credential.
- `contracts-library` `authorization.is_authorized` accepts it as a withdraw-0 of the native script (amount 0); the ledger checks the native script's signatures. Like any withdraw-0 credential it needs a one-time Conway `RegisterCredential` (witnessed by the native script, so `threshold` members sign it) **before** the `WalletConfig` launch.
- Launch order: register the governance native script → launch `WalletConfig` (governed) → launch the Smart Wallet (admin = governance credential), which also registers `fee_cap` and `quorum_auth`. `registerQuorumAuth` is skipped automatically when the indexer reports `quorum_auth` registered (Blockfrost/Demeter `accounts/{reward address}.active`); Yaci Store omits `active`, so it registers by default and a retry passes `registerQuorumAuth: false`.

> **Why not the Smart Wallet's `fee_cap` spender?** `fee_cap`'s withdraw handler only checks that the NFT-bearing wallet UTxO is spent in the transaction. It does not distinguish `Spend` from `Deposit`, and a `Deposit` with `depositors == []` needs **zero** member signatures, so anyone could satisfy `Script(fee_cap_hash)`. `quorum_auth` checks the M-of-N signatures itself and never looks at the wallet UTxO. The Smart Wallet keeps `fee_cap` as its own treasury spender; only the Cadence credential moves to `quorum_auth`.

---

## 6. Transactions Summary

| Transaction | Inputs | Ref Inputs | Mint | Outputs | Auth |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Settings Init / Update** | Seed / Settings UTxO | — | Settings NFT (on init) | Settings UTxO (`CadenceParams`) | Protocol Admin |
| **Register Governance Script** | Payer UTxOs | — | — | change | `RegisterCredential(Script(governance_native_hash))` witnessed by the `atLeast(threshold, sorted members)` native script: `threshold` member signatures (once per `WalletConfig`, before its launch) |
| **Launch / Propose / Apply / Close `WalletConfig`** | Seed / `WalletConfig` Settings UTxO | — | Settings NFT (launch) / burn (close) | Settings UTxO (`WalletConfig`) | withdraw-0 (amount 0) of the governance native script + `threshold` member signatures; never a single key |
| **Launch Smart Wallet** | Seed UTxO | — | Wallet NFT | Wallet UTxO + change | `admin` = the governance credential (withdraw-0 + `threshold` member signatures); registers `fee_cap` and, unless already registered, `quorum_auth` |
| **Register Quorum Auth** | Payer UTxOs | — | — | change | `RegisterCredential(Script(quorum_auth_hash))` with the `quorum_auth` `publish` witness (once per `WalletConfig`, before its first withdraw-0) |
| **Create Certified Batch** | `seed_ref` + Sponsor funding UTxOs | `Settings` UTxO | `+1 BatchCert(batch_id)` | `N` clean `cadence_vesting` UTxOs + `1` Batch Receipt UTxO (`BatchCert`) + Fee to `treasury_address` + change | Creator (`VerificationKey`, or withdraw-0 of `quorum_auth` + M member signatures) |
| **Claim** | `cadence_vesting` UTxO(s) | — | — | Beneficiary payout + clean continuing UTxO(s) if `now_lower < end_time` | Beneficiary (`VerificationKey` or `Script`) |
| **Revoke** | **Exactly 1** `cadence_vesting` UTxO | — | — | Frozen continuation (if any `owed_i > 0`) + unvested refund to an explicit `refundAddress` (default: the payer's change) | `revoker` (`VerificationKey`, or withdraw-0 of `quorum_auth` + M member signatures) |
| **Revoke via `quorum_auth`** | **Exactly 1** `cadence_vesting` UTxO | `WalletConfig` Settings UTxO | — | as **Revoke** | withdraw-0 of `Script(quorum_auth_hash)` + `threshold` member key signatures |
| **Cancel** | `cadence_vesting` UTxO (after `recovery_time`) | — | — | Remaining funds to locker | `locker` (`VerificationKey`, or withdraw-0 of `quorum_auth` + M member signatures) |

---

## 7. Security Invariants & Threat Model

| ID | Threat / Attack Vector | Enforced Invariant | Required Negative Test |
| :--- | :--- | :--- | :--- |
| **S1** | Claim 1 ms before `cliff_time` | `Finite(now_lower) >= cliff_time` | `fail` unit + Yaci E2E |
| **S2** | Over-claim (leave `< total - vested` in continuation) | `linear.validate_claim` `remainders_preserved` | `fail` unit + property test |
| **S3** | Backdate `Revoke` (no upper bound or `lower` instead of `upper`) | `Finite(upper_now)` required on `Revoke` | `fail` unit test |
| **S4** | Double-pay or under-pay on `Revoke` after prior partial `Claim` | `owed_i = max(0, input_qty_i - unvested_i)` | Property test (`aiken/fuzz`) + Yaci E2E |
| **S5** | Double-satisfaction: revoke 2 identical schedules in 1 tx with 1 frozen output | `script_input_count == 1` on `Revoke` | `fail` unit test |
| **S6** | Hijack `recovery_time` or `locker` on frozen continuation to immediately `Cancel` | `frozen.recovery_time == base.recovery_time`, `frozen.locker == base.locker`, `revoker == None` | `fail` unit test |
| **S7** | Revoke at `upper_now >= end_time` creating un-cancellable `COLD-02` UTxO | `upper_now < base.end_time` on `Revoke` | `fail` unit test |
| **S8** | Steal stake rewards by changing stake credential on frozen continuation | `out.address == own_input.address` | `fail` unit test |
| **S9** | Forge underfunded / malformed schedule in `batch_cert` (Issue #93 `COLD-02`/`CREA-01`/`CREA-02`) | `batch_cert` checks timestamps, `bundle_well_formed`, `qty >= total`, `InlineDatum`, `is_clean` | `fail` unit + Yaci E2E |
| **S10** | Dodge `Settings` fee or mint while `paused == True` | `batch_cert` reads authentic `Settings` ref input, checks `!paused` and `fee >= N * fee_per_schedule` | `fail` unit + Yaci E2E |
| **S11** | Revoke an irrevocable schedule (`revoker = None`) or unauthorized revoker | `expect Some(cred) = datum.revoker` + `is_authorized` | `fail` unit + Yaci E2E |
| **S12** | Admin pauses protocol to freeze existing beneficiaries' `Claim` | `Claim` does NOT check `Settings.paused`; only new `batch_cert` creation checks `paused` | Positive Yaci E2E test while paused! |
| **S13** | Satisfy an organizational credential without the quorum (a `Smart Wallet` `Deposit` with 0 signatures, 1-of-3 signatures, duplicate or non-member signatures, a missing `WalletConfig` reference input), or have one key rewrite or close the `WalletConfig` it reads (lower the threshold, burn the Settings NFT) | Organizational credentials are `Script(quorum_auth_hash)`, whose withdraw-0 runs `signed_m_of_n` itself (§5.3); the `WalletConfig` `proposeAuth`/`applyAuth` and the Smart Wallet `admin` are the immutable M-of-N governance native script (§5.3) | `fail` unit + Yaci E2E (0-signature `Deposit` and 1-of-3 `Revoke` rejected; single-key `WalletConfig` propose and close fail Plutus evaluation; a forced 1-of-3 governance withdraw-0 is refused by the node; 2-of-3 is accepted) |

---

## 8. Trust Boundaries & Honest Limitations

1. **Lineage-Based Certification:** Anyone can send an uncertified UTxO to `cadence_vesting`'s script address directly (open ledger). Certification guarantees are verified by **on-chain lineage**: the off-chain verifier authenticates the exact original schedule outpoints created in the canonical `BatchCert(batch_id)` mint transaction (verifying `BatchReceiptDatum` on that mint tx, not a later moved receipt), propagates certification across unambiguous `Revoke` (0-or-1 script output) and 1-to-1 `Claim` continuations, and treats full `Claim` and `Cancel` as terminal. The action of each spend is the `CadenceRedeemer` the indexer serves (`txs/{hash}/redeemers` `redeemer_data_hash`, matched against the three constant redeemer hashes); without it, the verifier infers an action only when the validator rules leave exactly one: `Revoke` (a revoker, an upper bound before `end_time`, no datum-copying continuation), a partial `Claim` (a lower bound in `[cliff_time, end_time)` and a continuation), or a full `Claim` (a lower bound in `[end_time, recovery_time]`, where `Cancel` cannot pass). After `recovery_time` both a full `Claim` and a `Cancel` pass, so a spend there without a served redeemer loses certification; a served `Cancel` whose lower bound is not after `recovery_time` loses it too. Indexer errors other than 404 (rate limits, 5xx, network) abort verification instead of being read as "absent". Because `linear.ak`'s partial `Claim` enforces `length(continuations) >= k`, whenever a partial `Claim` produces more continuing outputs than matching inputs (ambiguous correspondence), the verifier does **not** attribute individual certification to those outputs. Arbitrary external `Script` credentials in `beneficiary`/`locker`/`revoker` still depend on those external scripts' own liveness; `batch_cert` rejects malformed hash lengths (`!= 28` bytes), `Script(cadence_vesting_hash)`, and `Script(own_policy_id)`.
2. **Open-Source Fee Bypass:** Because `cadence_vesting` is open-source, someone can lock directly without calling `batch_cert` to avoid the flat ADA fee. Doing so forfeits on-chain lock certification, `BatchCert` lineage verification, and listing on the public unlock calendar — matching the open-source SaaS/certification moat of Streamflow and Sablier.
3. **Batch Size Limit:** Cardano's 16 KB transaction size and Plutus execution budget bound how many schedules fit in one certified transaction. Measured on Yaci DevKit (Phase 2, `batch_cert` script attached inline): **20 ADA schedules in one tx = 9,307 bytes (57% of 16,384), fee 0.907 ADA, `MINT` redeemer 4,075,462 mem (29% of 14M) / 1,424,549,543 steps (14% of 10B)**. The off-chain `chunkSchedules` helper defaults to **20 schedules per batch**, leaving headroom for native-token bundles and Script credentials; larger CSV imports are split into sequential certified batches.
4. **Certified Means Well-Formed, Not Generous:** `batch_cert` requires only `end_time < recovery_time`, so a certified schedule may have a recovery window of 1 ms (pinned by the `short_recovery_window_is_certified` test). Likewise, the stake credential of a schedule output is the batch creator's choice, so the locker can earn staking rewards on locked ADA, and a bundle may list many assets, which raises the cost of every later `Claim` and `Revoke`. None of these lets anyone take vested funds before `recovery_time`; they are terms the beneficiary should see. The off-chain `scheduleRisks` helper reports them (`short-recovery-window` below `MIN_RECOVERY_WINDOW_MS` = 30 days, `large-bundle` above `MAX_TESTED_BUNDLE` assets, `staked-lock` when the output address carries a stake credential), and the web app shows them on the batch page and before signing.
5. **Pre-Release Library Notice:** `contracts-library` `v0.2.0` is pre-release and unaudited; Mainnet rollout requires a Guarded Mainnet cap + independent security audit.
