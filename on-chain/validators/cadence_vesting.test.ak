use aiken/fuzz
use aiken/interval
use cadence_test_helpers.{
  ada, beneficiary_key, cadence_hash, cliff, end, frozen,
  key_output, locker_key, other_stake_key, out_ref, params, recovery, revocable,
  revoker_key, schedule, script_input, script_output, smart_wallet_script,
  start, token_policy, tx_after, tx_between, usdm, value_of, with_settings,
  with_smart_wallet,
}
use cadence_types.{CadenceDatum, CadenceRedeemer, Cancel, Claim, Revoke}
use cadence_vesting
use cardano/address.{Script, VerificationKey, from_script, with_delegation_key}
use cardano/assets
use cardano/transaction.{DatumHash, Input, Output, Transaction}
use contracts_library/vesting/linear.{vested_quantity}
use contracts_library/vesting/types.{VestingDatum}

// ----------------------------------------------------------------- fixtures

/// Run the validator for the input at index 0 (every fixture spends it).
fn spend(d: CadenceDatum, r: CadenceRedeemer, tx: Transaction) -> Bool {
  cadence_vesting.cadence_vesting.spend(Some(d), r, input_ref(), tx)
}

fn input_ref() {
  out_ref(0)
}

fn lovelace(qty: Int) {
  assets.from_lovelace(qty)
}

/// A `Revoke` transaction valid within `[upper - 100, upper]`, signed by the
/// revoker key.
fn revoke_tx(upper: Int, inputs: List<Input>, outputs: List<Output>) {
  tx_between(upper - 100, upper, inputs, outputs, [revoker_key])
}

fn refund(qty: Int) -> Output {
  key_output(revoker_key, lovelace(qty))
}

// Partial claim already happened: 500 of 1000 lovelace left in the UTxO.
fn after_partial_claim() -> Input {
  script_input(revocable(), lovelace(500), 0)
}

// ------------------------------------------------------------------- Claim

test claim_at_cliff() {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Claim,
    tx_after(
      cliff,
      [input],
      [script_output(revocable(), lovelace(500))],
      [beneficiary_key],
    ),
  )
}

test claim_partial_mid_schedule() {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Claim,
    tx_after(
      1700,
      [input],
      [script_output(revocable(), lovelace(300))],
      [beneficiary_key],
    ),
  )
}

test claim_full_after_end() {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Claim,
    tx_after(
      end,
      [input],
      [key_output(beneficiary_key, lovelace(1000))],
      [beneficiary_key],
    ),
  )
}

/// S12: pausing the protocol never freezes existing beneficiaries.
test claim_succeeds_while_paused() {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Claim,
    tx_after(
      1700,
      [input],
      [script_output(revocable(), lovelace(300))],
      [beneficiary_key],
    )
      |> with_settings(params(True, 5_000_000)),
  )
}

test claim_by_smart_wallet_beneficiary() {
  let base = VestingDatum { ..revocable().base, beneficiary: Script(smart_wallet_script) }
  let d = CadenceDatum { ..revocable(), base: base }
  let input = script_input(d, lovelace(1000), 0)
  spend(
    d,
    Claim,
    tx_after(1700, [input], [script_output(d, lovelace(300))], [])
      |> with_smart_wallet,
  )
}

/// After `Revoke` at 1700 the frozen schedule (start 1000, cliff 1500, end 1700) owes 700.
test claim_on_frozen_continuation_partial() {
  let f = frozen(revocable(), [ada(700)], 1700)
  let input = script_input(f, lovelace(700), 0)
  // At 1600 (past cliff 1500): vested = 700 * 600 / 700 = 600, remainder = 100.
  spend(
    f,
    Claim,
    tx_after(1600, [input], [script_output(f, lovelace(100))], [beneficiary_key]),
  )
}

/// Chained Revoke -> Claim with a validity window crossing the original cliff:
/// `Revoke` succeeds with `[1400, 1600]` (freezing 600 at end 1600), and the
/// beneficiary STILL cannot claim at 1450 (before original cliff 1500).
test revoke_crossing_cliff_blocks_pre_cliff_claim() fail {
  let orig = revocable()
  let f = frozen(orig, [ada(600)], 1600)
  let revoked_ok =
    spend(
      orig,
      Revoke,
      tx_between(
        1400,
        1600,
        [script_input(orig, lovelace(1000), 0)],
        [script_output(f, lovelace(600)), refund(400)],
        [revoker_key],
      ),
    )
  expect revoked_ok
  // Attempting a partial claim at 1450 (before original cliff 1500) MUST fail.
  let remainder = 600 - vested_quantity(600, start, 1600, 1450)
  spend(
    f,
    Claim,
    tx_after(
      1450,
      [script_input(f, lovelace(600), 0)],
      [script_output(f, lovelace(remainder))],
      [beneficiary_key],
    ),
  )
}

/// Chained Revoke -> Claim: once the frozen end (1600, past cliff 1500) is
/// reached, the beneficiary claims 100% of the frozen continuation.
test revoke_crossing_cliff_then_full_claim() {
  let orig = revocable()
  let f = frozen(orig, [ada(600)], 1600)
  let revoked_ok =
    spend(
      orig,
      Revoke,
      tx_between(
        1400,
        1600,
        [script_input(orig, lovelace(1000), 0)],
        [script_output(f, lovelace(600)), refund(400)],
        [revoker_key],
      ),
    )
  let claimed_ok =
    spend(
      f,
      Claim,
      tx_after(
        1600,
        [script_input(f, lovelace(600), 0)],
        [key_output(beneficiary_key, lovelace(600))],
        [beneficiary_key],
      ),
    )
  revoked_ok && claimed_ok
}

test claim_on_frozen_continuation_full() {
  let f = frozen(revocable(), [ada(700)], 1700)
  let input = script_input(f, lovelace(700), 0)
  spend(
    f,
    Claim,
    tx_after(
      1700,
      [input],
      [key_output(beneficiary_key, lovelace(700))],
      [beneficiary_key],
    ),
  )
}

/// S1: 1 ms before the cliff nothing is claimable, even though the linear
/// curve alone would release 499.
test s1_claim_before_cliff() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Claim,
    tx_after(
      cliff - 1,
      [input],
      [script_output(revocable(), lovelace(501))],
      [beneficiary_key],
    ),
  )
}

/// S2: leaving less than `total - vested` in the continuation.
test s2_over_claim() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Claim,
    tx_after(
      1700,
      [input],
      [script_output(revocable(), lovelace(299))],
      [beneficiary_key],
    ),
  )
}

test claim_without_finite_lower_bound() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Claim,
    Transaction {
      ..tx_after(
          0,
          [input],
          [key_output(beneficiary_key, lovelace(1000))],
          [beneficiary_key],
        ),
      validity_range: interval.before(end + 10),
    },
  )
}

test claim_unauthorized_beneficiary() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Claim,
    tx_after(
      1700,
      [input],
      [script_output(revocable(), lovelace(300))],
      [revoker_key],
    ),
  )
}

test claim_cliff_before_start() fail {
  let d = CadenceDatum { ..revocable(), cliff_time: start - 1 }
  let input = script_input(d, lovelace(1000), 0)
  spend(
    d,
    Claim,
    tx_after(1700, [input], [script_output(d, lovelace(300))], [beneficiary_key]),
  )
}

test claim_cliff_at_end() fail {
  let d = CadenceDatum { ..revocable(), cliff_time: end }
  let input = script_input(d, lovelace(1000), 0)
  spend(
    d,
    Claim,
    tx_after(
      end,
      [input],
      [key_output(beneficiary_key, lovelace(1000))],
      [beneficiary_key],
    ),
  )
}

fn from_cliff() -> Fuzzer<Int> {
  fuzz.int_between(cliff, end + 100)
}

fn before_end() -> Fuzzer<Int> {
  fuzz.int_between(cliff, end - 1)
}

fn before_cliff() -> Fuzzer<Int> {
  fuzz.int_between(start, cliff - 1)
}

/// Claim at any time from the cliff on with the exact remainder is accepted.
test prop_claim_exact_remainder(now via from_cliff()) {
  let remainder = 1000 - vested_quantity(1000, start, end, now)
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Claim,
    tx_after(
      now,
      [input],
      [script_output(revocable(), lovelace(remainder))],
      [beneficiary_key],
    ),
  )
}

/// S2 (property): one lovelace short of the remainder always fails.
test prop_s2_claim_one_short(now via before_end()) fail {
  let remainder = 1000 - vested_quantity(1000, start, end, now)
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Claim,
    tx_after(
      now,
      [input],
      [script_output(revocable(), lovelace(remainder - 1))],
      [beneficiary_key],
    ),
  )
}

/// S1 (property): no claim before the cliff, even when leaving the exact linear
/// remainder (so `now == start` fails strictly on the cliff guard, not remainder).
test prop_s1_no_claim_before_cliff(now via before_cliff()) fail {
  let remainder = 1000 - vested_quantity(1000, start, end, now)
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Claim,
    tx_after(
      now,
      [input],
      [script_output(revocable(), lovelace(remainder))],
      [beneficiary_key],
    ),
  )
}

// ------------------------------------------------------------------ Cancel

test cancel_after_recovery() {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Cancel,
    tx_after(
      recovery + 1,
      [input],
      [key_output(locker_key, lovelace(1000))],
      [locker_key],
    ),
  )
}

test cancel_before_recovery() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Cancel,
    tx_after(
      recovery - 1,
      [input],
      [key_output(locker_key, lovelace(1000))],
      [locker_key],
    ),
  )
}

test cancel_unauthorized_locker() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Cancel,
    tx_after(
      recovery + 1,
      [input],
      [key_output(revoker_key, lovelace(1000))],
      [revoker_key],
    ),
  )
}

// ----------------------------------------------------------- Revoke: valid

test revoke_before_cliff_needs_no_continuation() {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(revocable(), Revoke, revoke_tx(cliff - 100, [input], [refund(1000)]))
}

test revoke_mid_schedule_freezes_vested() {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Revoke,
    revoke_tx(
      1700,
      [input],
      [
        script_output(frozen(revocable(), [ada(700)], 1700), lovelace(700)),
        refund(300),
      ],
    ),
  )
}

/// S4: after a 500 partial claim, at 1800 the unvested part is 200, so the
/// beneficiary is owed 500 - 200 = 300 (not the raw vested 800).
test revoke_after_partial_claim_exact_owed() {
  spend(
    revocable(),
    Revoke,
    revoke_tx(
      1800,
      [after_partial_claim()],
      [
        script_output(frozen(revocable(), [ada(300)], 1800), lovelace(300)),
        refund(200),
      ],
    ),
  )
}

test revoke_after_everything_vested_was_claimed() {
  // At 1700, 700 vested; the beneficiary already took all of it.
  let input = script_input(revocable(), lovelace(300), 0)
  spend(revocable(), Revoke, revoke_tx(1700, [input], [refund(300)]))
}

test revoke_by_smart_wallet() {
  let d = schedule([ada(1000)], Some(Script(smart_wallet_script)))
  let input = script_input(d, lovelace(1000), 0)
  spend(
    d,
    Revoke,
    tx_between(
      1600,
      1700,
      [input],
      [script_output(frozen(d, [ada(700)], 1700), lovelace(700)), refund(300)],
      [],
    )
      |> with_smart_wallet,
  )
}

test revoke_multi_asset() {
  let d = schedule([ada(1000), usdm(2000)], Some(VerificationKey(revoker_key)))
  let input = script_input(d, value_of(1000, 2000), 0)
  // At `upper == cliff`, frozen end is `cliff + 1` so `cliff < end` holds.
  spend(
    d,
    Revoke,
    revoke_tx(
      cliff,
      [input],
      [
        script_output(
          frozen(d, [ada(500), usdm(1000)], cliff + 1),
          value_of(500, 1000),
        ),
      ],
    ),
  )
}

/// ada already claimed down to its unvested part: only USDM is frozen, and the
/// revoker tops up min-ada on the continuation.
test revoke_multi_asset_drops_settled_asset() {
  let d = schedule([ada(1000), usdm(2000)], Some(VerificationKey(revoker_key)))
  let input = script_input(d, value_of(300, 2000), 0)
  spend(
    d,
    Revoke,
    revoke_tx(
      1700,
      [input],
      [
        script_output(frozen(d, [usdm(1400)], 1700), value_of(1_500_000, 1400)),
      ],
    ),
  )
}

/// Non-divisible schedule (`total = 1_000_003` over `997` ms) to exercise integer
/// floor rounding plus arbitrary `input_qty` below, equal to, and above unvested.
fn rounding_schedule() -> CadenceDatum {
  let t_end = start + 997
  CadenceDatum {
    base: VestingDatum {
      ..revocable().base,
      vesting: [ada(1_000_003)],
      start_time: start,
      end_time: t_end,
      recovery_time: t_end + 1000,
    },
    cliff_time: start + 499,
    revoker: Some(VerificationKey(revoker_key)),
    batch_id: #"b0",
  }
}

/// S4 (property): for arbitrary `input_qty` (underfunded, partial-claimed, exact,
/// or over-funded) and any revocation time before `end_time`, the exact
/// `max(0, input - unvested)` continuation is accepted.
fn revoke_scenario() -> Fuzzer<(Int, Int)> {
  let t_end = start + 997
  fuzz.tuple(
    fuzz.int_between(start - 200, t_end - 1),
    fuzz.int_between(0, 1_050_000),
  )
}

fn expected_owed(upper: Int, input_qty: Int) -> Int {
  let d = rounding_schedule()
  let unvested =
    if upper < d.cliff_time {
      1_000_003
    } else {
      1_000_003 - vested_quantity(1_000_003, d.base.start_time, d.base.end_time, upper)
    }
  if input_qty > unvested {
    input_qty - unvested
  } else {
    0
  }
}

fn revoke_with_owed(upper: Int, input_qty: Int, delta: Int) -> Bool {
  let d = rounding_schedule()
  let owed = expected_owed(upper, input_qty)
  let input = script_input(d, lovelace(input_qty), 0)
  let frozen_end =
    if upper > d.cliff_time {
      upper
    } else {
      d.cliff_time + 1
    }
  let outputs =
    if owed == 0 {
      []
    } else {
      [
        script_output(
          frozen(d, [ada(owed)], frozen_end),
          lovelace(owed + delta),
        ),
      ]
    }
  spend(d, Revoke, revoke_tx(upper, [input], outputs))
}

test prop_s4_revoke_exact_owed((upper, input_qty) via revoke_scenario()) {
  revoke_with_owed(upper, input_qty, 0)
}

/// Revocations where the beneficiary is strictly owed something (`owed > 0`).
fn owing_scenario() -> Fuzzer<(Int, Int)> {
  let d = rounding_schedule()
  fuzz.int_between(d.cliff_time, d.base.end_time - 1)
    |> fuzz.and_then(
        fn(upper) {
          let unvested =
            1_000_003 - vested_quantity(
              1_000_003,
              d.base.start_time,
              d.base.end_time,
              upper,
            )
          fuzz.int_between(unvested + 1, 1_050_000)
            |> fuzz.map(fn(input_qty) { (upper, input_qty) })
        },
      )
}

/// S4 (property): underpaying the frozen continuation by one always fails.
test prop_s4_revoke_underpaid((upper, input_qty) via owing_scenario()) fail {
  revoke_with_owed(upper, input_qty, -1)
}

/// Realistic 3-step lifecycle with min-ADA: USDM-only schedule (2 ADA min-UTxO)
/// -> partial Claim -> Revoke (revoker tops up min-ADA on frozen USDM) -> final Claim.
test lifecycle_usdm_min_ada_claim_revoke_claim() {
  let d = schedule([usdm(10_000)], Some(VerificationKey(revoker_key)))
  // Step 1: partial Claim of 5_000 USDM at cliff (1500), keeping 2 ADA min-UTxO.
  let c1 =
    spend(
      d,
      Claim,
      tx_after(
        cliff,
        [script_input(d, value_of(2_000_000, 10_000), 0)],
        [
          script_output(d, value_of(2_000_000, 5_000)),
          key_output(beneficiary_key, value_of(1_500_000, 5_000)),
        ],
        [beneficiary_key],
      ),
    )
  // Step 2: Revoke at 1800 (unvested = 2_000 USDM, owed = 5_000 - 2_000 = 3_000 USDM).
  let f = frozen(d, [usdm(3_000)], 1800)
  let r1 =
    spend(
      d,
      Revoke,
      revoke_tx(
        1800,
        [script_input(d, value_of(2_000_000, 5_000), 0)],
        [
          script_output(f, value_of(1_500_000, 3_000)),
          key_output(revoker_key, value_of(2_000_000, 2_000)),
        ],
      ),
    )
  // Step 3: Beneficiary claims full frozen 3_000 USDM + min-ADA at 1800.
  let c2 =
    spend(
      f,
      Claim,
      tx_after(
        1800,
        [script_input(f, value_of(1_500_000, 3_000), 0)],
        [key_output(beneficiary_key, value_of(1_500_000, 3_000))],
        [beneficiary_key],
      ),
    )
  c1 && r1 && c2
}

// --------------------------------------------------------- Revoke: attacks

/// S3: no finite upper bound means the revoker could backdate.
test s3_revoke_without_upper_bound() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Revoke,
    tx_after(
      1700,
      [input],
      [
        script_output(frozen(revocable(), [ada(700)], 1700), lovelace(700)),
        refund(300),
      ],
      [revoker_key],
    ),
  )
}

/// S4: paying one lovelace less than owed.
test s4_revoke_after_partial_claim_underpaid() fail {
  spend(
    revocable(),
    Revoke,
    revoke_tx(
      1800,
      [after_partial_claim()],
      [
        script_output(frozen(revocable(), [ada(300)], 1800), lovelace(299)),
        refund(201),
      ],
    ),
  )
}

/// S4: freezing the raw vested amount (800) instead of `input - unvested`.
test s4_revoke_freezes_raw_vested() fail {
  spend(
    revocable(),
    Revoke,
    revoke_tx(
      1800,
      [after_partial_claim()],
      [script_output(frozen(revocable(), [ada(800)], 1800), lovelace(800))],
    ),
  )
}

/// S5: two identical schedules revoked with a single frozen continuation.
test s5_double_satisfaction() fail {
  let a = script_input(revocable(), lovelace(1000), 0)
  let b = script_input(revocable(), lovelace(1000), 1)
  spend(
    revocable(),
    Revoke,
    revoke_tx(
      1700,
      [a, b],
      [
        script_output(frozen(revocable(), [ada(700)], 1700), lovelace(700)),
        refund(1300),
      ],
    ),
  )
}

fn revoke_with_frozen(f: CadenceDatum) -> Bool {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Revoke,
    revoke_tx(1700, [input], [script_output(f, lovelace(700)), refund(300)]),
  )
}

fn frozen_base() -> VestingDatum {
  frozen(revocable(), [ada(700)], 1700).base
}

/// S6: pulling `recovery_time` forward to `Cancel` the frozen funds early.
test s6_recovery_time_hijack() fail {
  revoke_with_frozen(
    CadenceDatum {
      ..frozen(revocable(), [ada(700)], 1700),
      base: VestingDatum { ..frozen_base(), recovery_time: 1701 },
    },
  )
}

/// S6: swapping the locker for the revoker.
test s6_locker_hijack() fail {
  revoke_with_frozen(
    CadenceDatum {
      ..frozen(revocable(), [ada(700)], 1700),
      base: VestingDatum { ..frozen_base(), locker: VerificationKey(revoker_key) },
    },
  )
}

test s6_beneficiary_hijack() fail {
  revoke_with_frozen(
    CadenceDatum {
      ..frozen(revocable(), [ada(700)], 1700),
      base: VestingDatum {
        ..frozen_base(),
        beneficiary: VerificationKey(revoker_key),
      },
    },
  )
}

test s6_frozen_stays_revocable() fail {
  revoke_with_frozen(
    CadenceDatum {
      ..frozen(revocable(), [ada(700)], 1700),
      revoker: Some(VerificationKey(revoker_key)),
    },
  )
}

test revoke_frozen_end_time_extended() fail {
  revoke_with_frozen(frozen(revocable(), [ada(700)], end))
}

test revoke_frozen_batch_id_changed() fail {
  revoke_with_frozen(
    CadenceDatum { ..frozen(revocable(), [ada(700)], 1700), batch_id: #"b1" },
  )
}

/// S7: revoking at or after `end_time` is forbidden.
test s7_revoke_at_end_time() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Revoke,
    revoke_tx(
      end,
      [input],
      [script_output(frozen(revocable(), [ada(1000)], end), lovelace(1000))],
    ),
  )
}

/// S8: continuation keeps the script but redirects staking rewards.
test s8_stake_credential_hijack() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  let hijacked =
    Output {
      ..script_output(frozen(revocable(), [ada(700)], 1700), lovelace(700)),
      address: from_script(cadence_hash) |> with_delegation_key(other_stake_key),
    }
  spend(revocable(), Revoke, revoke_tx(1700, [input], [hijacked, refund(300)]))
}

/// S11: an irrevocable schedule can never be revoked.
test s11_revoke_irrevocable() fail {
  let d = schedule([ada(1000)], None)
  let input = script_input(d, lovelace(1000), 0)
  spend(
    d,
    Revoke,
    revoke_tx(
      1700,
      [input],
      [script_output(frozen(d, [ada(700)], 1700), lovelace(700)), refund(300)],
    ),
  )
}

/// S11: the configured revoker did not sign.
test s11_revoke_unauthorized() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Revoke,
    tx_between(
      1600,
      1700,
      [input],
      [
        script_output(frozen(revocable(), [ada(700)], 1700), lovelace(700)),
        refund(300),
      ],
      [beneficiary_key],
    ),
  )
}

/// S11: a Smart Wallet revoker that was not invoked (no withdraw-0).
test s11_revoke_smart_wallet_not_invoked() fail {
  let d = schedule([ada(1000)], Some(Script(smart_wallet_script)))
  let input = script_input(d, lovelace(1000), 0)
  spend(
    d,
    Revoke,
    tx_between(
      1600,
      1700,
      [input],
      [script_output(frozen(d, [ada(700)], 1700), lovelace(700)), refund(300)],
      [revoker_key],
    ),
  )
}

/// The frozen continuation is irrevocable: a second `Revoke` fails.
test revoke_frozen_continuation_twice() fail {
  let f = frozen(revocable(), [ada(700)], 1700)
  let input = script_input(f, lovelace(700), 0)
  spend(f, Revoke, revoke_tx(1650, [input], [refund(700)]))
}

test revoke_non_inline_datum() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  let hashed =
    Input { ..input, output: Output { ..input.output, datum: DatumHash(#"00") } }
  spend(revocable(), Revoke, revoke_tx(cliff - 100, [hashed], [refund(1000)]))
}

test revoke_malformed_schedule() fail {
  let d =
    CadenceDatum {
      ..revocable(),
      base: VestingDatum { ..revocable().base, recovery_time: end },
    }
  let input = script_input(d, lovelace(1000), 0)
  spend(d, Revoke, revoke_tx(cliff - 100, [input], [refund(1000)]))
}

test revoke_cliff_before_start() fail {
  let d = CadenceDatum { ..revocable(), cliff_time: start - 1 }
  let input = script_input(d, lovelace(1000), 0)
  spend(
    d,
    Revoke,
    revoke_tx(
      1700,
      [input],
      [script_output(frozen(d, [ada(700)], 1700), lovelace(700)), refund(300)],
    ),
  )
}

test revoke_cliff_at_end() fail {
  let d = CadenceDatum { ..revocable(), cliff_time: end }
  let input = script_input(d, lovelace(1000), 0)
  spend(d, Revoke, revoke_tx(1700, [input], [refund(1000)]))
}

/// A duplicated key would count the same lovelace twice in the frozen bundle.
test revoke_duplicate_key_bundle() fail {
  let d = schedule([ada(500), ada(500)], Some(VerificationKey(revoker_key)))
  let input = script_input(d, lovelace(1000), 0)
  spend(
    d,
    Revoke,
    revoke_tx(
      1700,
      [input],
      [script_output(frozen(d, [ada(850), ada(850)], 1700), lovelace(1000))],
    ),
  )
}

test revoke_dirty_continuation_token() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Revoke,
    revoke_tx(
      1700,
      [input],
      [
        script_output(
          frozen(revocable(), [ada(700)], 1700),
          lovelace(700) |> assets.add(token_policy, "JUNK", 1),
        ),
        refund(300),
      ],
    ),
  )
}

test revoke_continuation_with_reference_script() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Revoke,
    revoke_tx(
      1700,
      [input],
      [
        Output {
          ..script_output(frozen(revocable(), [ada(700)], 1700), lovelace(700)),
          reference_script: Some(#"01"),
        },
        refund(300),
      ],
    ),
  )
}

test revoke_missing_continuation() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(revocable(), Revoke, revoke_tx(1700, [input], [refund(1000)]))
}

test revoke_rejects_extra_script_output_when_owed_zero() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  spend(
    revocable(),
    Revoke,
    revoke_tx(
      cliff - 100,
      [input],
      [script_output(revocable(), lovelace(100)), refund(900)],
    ),
  )
}

test revoke_rejects_duplicate_frozen_continuations() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  let cont = script_output(frozen(revocable(), [ada(700)], 1700), lovelace(700))
  spend(revocable(), Revoke, revoke_tx(1700, [input], [cont, cont]))
}

test spend_without_datum() fail {
  let input = script_input(revocable(), lovelace(1000), 0)
  cadence_vesting.cadence_vesting.spend(
    None,
    Cancel,
    input_ref(),
    tx_after(
      recovery + 1,
      [input],
      [key_output(locker_key, lovelace(1000))],
      [locker_key],
    ),
  )
}
