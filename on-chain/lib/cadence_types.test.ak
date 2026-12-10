use aiken/cbor
use aiken/collection/list
use aiken/fuzz
use cadence_test_helpers.{
  ada, batch_policy, beneficiary_key, cadence_address, cadence_hash, cliff, end,
  smart_wallet_script, start, token_name, token_policy, usdm, value_of,
}
use cadence_types.{
  CadenceParams, ProtocolSettings, compute_frozen_bundle, frozen_end_time,
  is_clean_output, is_valid_credential,
}
use cardano/address.{
  Address, Script, VerificationKey, from_verification_key, with_delegation_key,
}
use cardano/assets
use cardano/transaction.{NoDatum, Output}
use contracts_library/vesting/linear.{bundle_well_formed, vested_quantity}
use contracts_library/vesting/types.{VestedAsset}

// ------------------------------------------------------------------ fuzzers

/// (total, already_claimed, upper_now) for a single-asset schedule on the
/// reference timeline, where `already_claimed` never exceeds what had vested.
fn single_asset() -> Fuzzer<(Int, Int, Int)> {
  fuzz.int_between(0, 1_000_000_000)
    |> fuzz.and_then(
        fn(total) {
          fuzz.int_between(start - 200, end + 200)
            |> fuzz.and_then(
                fn(upper_now) {
                  let vested_by_now = if upper_now < cliff {
                    0
                  } else {
                    vested_quantity(total, start, end, upper_now)
                  }
                  fuzz.int_between(0, vested_by_now)
                    |> fuzz.map(fn(claimed) { (total, claimed, upper_now) })
                },
              )
        },
      )
}

fn owed_single(total: Int, input_qty: Int, upper_now: Int) -> Int {
  when
    compute_frozen_bundle(
      [ada(total)],
      assets.from_lovelace(input_qty),
      start,
      cliff,
      end,
      upper_now,
    )
  is {
    [] -> 0
    [a] -> a.total
    _ -> fail @"single asset produced several entries"
  }
}

fn unvested_at(total: Int, upper_now: Int) -> Int {
  if upper_now < cliff {
    total
  } else {
    total - vested_quantity(total, start, end, upper_now)
  }
}

// -------------------------------------------------------------- properties

/// Conservation: what the beneficiary is owed plus what the revoker recovers is
/// exactly the input, and the revoker never recovers more than is unvested.
test prop_conservation((total, claimed, upper_now) via single_asset()) {
  let input_qty = total - claimed
  let owed = owed_single(total, input_qty, upper_now)
  let refund = input_qty - owed
  owed >= 0 && refund >= 0 && refund <= unvested_at(total, upper_now)
}

/// Exact partial-claim math (S4): owed is `input - unvested`, never the raw
/// vested amount, so prior claims are not paid twice.
test prop_owed_is_input_minus_unvested(
  (total, claimed, upper_now) via single_asset(),
) {
  let input_qty = total - claimed
  let expected = input_qty - unvested_at(total, upper_now)
  owed_single(total, input_qty, upper_now) == if expected > 0 {
    expected
  } else {
    0
  }
}

/// No underflow: owed is never negative and drops out when the input holds no
/// more than the unvested remainder.
test prop_no_underflow((total, claimed, upper_now) via single_asset()) {
  let input_qty = total - claimed
  let owed = owed_single(total, input_qty, upper_now)
  owed >= 0 && if input_qty <= unvested_at(total, upper_now) {
    owed == 0
  } else {
    owed > 0
  }
}

/// Monotonicity: revoking later never owes the beneficiary less.
test prop_monotonic_in_time((total, claimed, upper_now) via single_asset()) {
  let input_qty = total - claimed
  owed_single(total, input_qty, upper_now) <= owed_single(
    total,
    input_qty,
    upper_now + 1,
  )
}

/// Without prior claims, owed is exactly what has vested (zero before cliff).
test prop_unclaimed_owes_vested((total, _claimed, upper_now) via single_asset()) {
  owed_single(total, total, upper_now) == total - unvested_at(total, upper_now)
}

/// (total, input_qty, duration, upper_now) exercising division remainders
/// plus `input_qty` strictly below, equal to, and strictly above `unvested`
/// (including over-funding beyond `total`).
fn single_asset_full() -> Fuzzer<(Int, Int, Int, Int)> {
  fuzz.int_between(1, 1_000_000_000)
    |> fuzz.and_then(
        fn(total) {
          fuzz.int_between(2, 10_000)
            |> fuzz.and_then(
                fn(duration) {
                  let t_end = start + duration
                  fuzz.int_between(start - 200, t_end + 200)
                    |> fuzz.and_then(
                        fn(upper_now) {
                          fuzz.int_between(0, total + 50_000)
                            |> fuzz.map(
                                fn(input_qty) {
                                  (total, input_qty, duration, upper_now)
                                },
                              )
                        },
                      )
                },
              )
        },
      )
}

fn unvested_for(total: Int, duration: Int, upper_now: Int) -> Int {
  let t_cliff = start + duration / 2
  let t_end = start + duration
  if upper_now < t_cliff {
    total
  } else {
    total - vested_quantity(total, start, t_end, upper_now)
  }
}

test prop_arbitrary_input_and_rounding(
  (total, input_qty, duration, upper_now) via single_asset_full(),
) {
  let t_cliff = start + duration / 2
  let t_end = start + duration
  let unvested = unvested_for(total, duration, upper_now)
  let expected_owed = if input_qty > unvested {
    input_qty - unvested
  } else {
    0
  }
  let expected_list = if expected_owed > 0 {
    [ada(expected_owed)]
  } else {
    []
  }
  let actual = compute_frozen_bundle(
    [ada(total)],
    assets.from_lovelace(input_qty),
    start,
    t_cliff,
    t_end,
    upper_now,
  )
  actual == expected_list && input_qty - expected_owed <= unvested
}

/// Strict ascending `(policy, name)` order AND exact per-asset owed amounts
/// across three independent assets with independent input quantities.
fn bundle() -> Fuzzer<(List<VestedAsset>, List<Int>, Int, Int)> {
  fuzz.map3(
    fuzz.int_between(1, 1_000_000),
    fuzz.int_between(1, 1_000_000),
    fuzz.int_between(1, 1_000_000),
    fn(a, b, c) {
      [
        ada(a),
        VestedAsset { policy: token_policy, name: "A", total: b },
        VestedAsset { policy: token_policy, name: token_name, total: c },
      ]
    },
  )
    |> fuzz.and_then(
        fn(vesting) {
          fuzz.map3(
            fuzz.int_between(0, 1_100_000),
            fuzz.int_between(0, 1_100_000),
            fuzz.int_between(0, 1_100_000),
            fn(q1, q2, q3) { [q1, q2, q3] },
          )
            |> fuzz.and_then(
                fn(qtys) {
                  fuzz.int_between(3, 997)
                    |> fuzz.and_then(
                        fn(duration) {
                          fuzz.int_between(start - 100, start + duration)
                            |> fuzz.map(
                                fn(now) { (vesting, qtys, duration, now) },
                              )
                        },
                      )
                },
              )
        },
      )
}

test prop_order_preserved((vesting, qtys, duration, upper_now) via bundle()) {
  let t_cliff = start + duration / 2
  let t_end = start + duration
  let paired = list.zip(vesting, qtys)
  let input = list.foldl(
    paired,
    assets.zero,
    fn(pair, acc) {
      let (a, q) = pair
      if q > 0 {
        assets.add(acc, a.policy, a.name, q)
      } else {
        acc
      }
    },
  )
  let expected = list.filter_map(
    paired,
    fn(pair) {
      let (a, q) = pair
      let unvested = unvested_for(a.total, duration, upper_now)
      if q > unvested {
        Some(VestedAsset { ..a, total: q - unvested })
      } else {
        None
      }
    },
  )
  let frozen = compute_frozen_bundle(
    vesting,
    input,
    start,
    t_cliff,
    t_end,
    upper_now,
  )
  frozen == expected && bundle_well_formed(frozen)
}

// -------------------------------------------------------------- unit tests

test pre_cliff_exactly_funded_owes_nothing() {
  compute_frozen_bundle(
    [ada(1000), usdm(500)],
    value_of(1000, 500),
    start,
    cliff,
    end,
    cliff - 1,
  ) == []
}

test at_cliff_owes_vested_multi_asset() {
  compute_frozen_bundle(
    [ada(1000), usdm(2000)],
    value_of(1000, 2000),
    start,
    cliff,
    end,
    cliff,
  ) == [ada(500), usdm(1000)]
}

test partial_claim_owes_input_minus_unvested() {
  // 500 already claimed at the cliff; at 1800, 200 is unvested and 300 owed.
  compute_frozen_bundle([ada(1000)], value_of(500, 0), start, cliff, end, 1800) == [
    ada(300),
  ]
}

test fully_claimed_asset_drops_out() {
  // ada already claimed down to the unvested remainder; only USDM is owed.
  compute_frozen_bundle(
    [ada(1000), usdm(2000)],
    value_of(300, 2000),
    start,
    cliff,
    end,
    1700,
  ) == [usdm(1400)]
}

test frozen_end_time_after_cliff() {
  frozen_end_time(cliff, 1700) == 1700 && frozen_end_time(cliff, cliff) == cliff + 1 && frozen_end_time(
    cliff,
    cliff - 50,
  ) == cliff + 1
}

test valid_credentials_checked() {
  is_valid_credential(
    VerificationKey(beneficiary_key),
    cadence_hash,
    batch_policy,
  ) && is_valid_credential(
    Script(smart_wallet_script),
    cadence_hash,
    batch_policy,
  ) && !is_valid_credential(VerificationKey(#"01"), cadence_hash, batch_policy) && !is_valid_credential(
    Script(#"01"),
    cadence_hash,
    batch_policy,
  ) && !is_valid_credential(Script(cadence_hash), cadence_hash, batch_policy) && !is_valid_credential(
    Script(batch_policy),
    cadence_hash,
    batch_policy,
  )
}

fn output_with(value: assets.Assets, script: Option<ByteArray>) -> Output {
  Output {
    address: cadence_address(),
    value,
    datum: NoDatum,
    reference_script: script,
  }
}

test clean_output_allows_ada_and_listed() {
  is_clean_output(output_with(value_of(10, 5), None), [usdm(5)])
}

test dirty_output_rejects_unlisted_token() {
  !is_clean_output(output_with(value_of(10, 5), None), [ada(10)])
}

test dirty_output_rejects_reference_script() {
  !is_clean_output(output_with(value_of(10, 0), Some(#"01")), [ada(10)])
}

// ------------------------------------------- Settings CBOR vectors (pinned)
//
// `cbor.serialise(ProtocolSettings { params })` byte for byte, fee 2 ADA. The
// off-chain codec (off-chain/src/settings.test.ts) pins the same strings. A
// Plutus `Address` carries no network byte, so each vector holds for both the
// testnet (0) and mainnet (1) bech32 forms of the address.

const vector_key = #"11111111111111111111111111111111111111111111111111111111"

const vector_stake = #"22222222222222222222222222222222222222222222222222222222"

fn settings_cbor(paused: Bool, treasury: Address) -> ByteArray {
  cbor.serialise(
    ProtocolSettings {
      params: CadenceParams {
        paused,
        fee_per_schedule_lovelace: 2_000_000,
        treasury_address: treasury,
      },
    },
  )
}

test settings_vector_enterprise_unpaused() {
  settings_cbor(False, from_verification_key(vector_key)) == #"d8799fd8799fd879801a001e8480d8799fd8799f581c11111111111111111111111111111111111111111111111111111111ffd87a80ffffff"
}

test settings_vector_enterprise_paused() {
  settings_cbor(True, from_verification_key(vector_key)) == #"d8799fd8799fd87a801a001e8480d8799fd8799f581c11111111111111111111111111111111111111111111111111111111ffd87a80ffffff"
}

test settings_vector_base_unpaused() {
  settings_cbor(
    False,
    from_verification_key(vector_key) |> with_delegation_key(vector_stake),
  ) == #"d8799fd8799fd879801a001e8480d8799fd8799f581c11111111111111111111111111111111111111111111111111111111ffd8799fd8799fd8799f581c22222222222222222222222222222222222222222222222222222222ffffffffffff"
}

test settings_vector_base_paused() {
  settings_cbor(
    True,
    from_verification_key(vector_key) |> with_delegation_key(vector_stake),
  ) == #"d8799fd8799fd87a801a001e8480d8799fd8799f581c11111111111111111111111111111111111111111111111111111111ffd8799fd8799fd8799f581c22222222222222222222222222222222222222222222222222222222ffffffffffff"
}
