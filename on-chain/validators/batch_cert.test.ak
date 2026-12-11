use aiken/cbor
use aiken/collection/list
use aiken/crypto
use aiken/fuzz
use batch_cert
use cadence_test_helpers.{
  ada, batch_policy, creator_key, key_input, key_output, out_ref, params,
  revoker_key, schedule, settings_policy, settings_token_name,
  smart_wallet_script, token_policy, treasury_address, usdm, value_of,
  with_settings,
}
use cadence_test_helpers as h
use cadence_types.{BatchReceiptDatum, CadenceDatum, CadenceParams, CertifyBatch}
use cardano/address.{
  Credential, Script, VerificationKey, from_script, from_verification_key,
  with_delegation_key,
}
use cardano/assets.{Assets}
use cardano/transaction.{
  DatumHash, InlineDatum, NoDatum, Output, Transaction, placeholder,
}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}

// ----------------------------------------------------------------- fixtures

const fee = 1_000_000

fn seed() {
  out_ref(7)
}

fn batch_id() -> ByteArray {
  crypto.blake2b_256(cbor.serialise(seed()))
}

fn certified(vesting: List<VestedAsset>) -> CadenceDatum {
  CadenceDatum {
    ..schedule(vesting, Some(VerificationKey(revoker_key))),
    batch_id: batch_id(),
  }
}

/// A schedule output holding exactly its 1000-lovelace bundle.
fn lock() -> Output {
  h.script_output(certified([ada(1000)]), assets.from_lovelace(1000))
}

fn cert() -> Assets {
  assets.from_asset(batch_policy, batch_id(), 1)
}

fn receipt_with(n: Int, creator: Credential) -> Output {
  Output {
    address: from_verification_key(creator_key),
    value: assets.from_lovelace(2_000_000) |> assets.merge(cert()),
    datum: InlineDatum(
      BatchReceiptDatum { batch_id: batch_id(), schedule_count: n, creator },
    ),
    reference_script: None,
  }
}

fn receipt(n: Int) -> Output {
  receipt_with(n, VerificationKey(creator_key))
}

fn fee_output(lovelace: Int) -> Output {
  Output {
    address: treasury_address(),
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn mint_tx(outputs: List<Output>, p: CadenceParams) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [key_input(creator_key, assets.from_lovelace(1_000_000_000), 7)],
    outputs,
    mint: cert(),
    extra_signatories: [creator_key],
  }
    |> with_settings(p)
}

/// A batch of `schedules` with its receipt and the exact fee at `fee`/schedule.
fn batch(schedules: List<Output>) -> Transaction {
  let n = list.length(schedules)
  mint_tx(
    list.concat(schedules, [receipt(n), fee_output(n * fee)]),
    params(False, fee),
  )
}

fn certify(tx: Transaction) -> Bool {
  batch_cert.batch_cert.mint(
    h.cadence_hash,
    settings_policy,
    settings_token_name,
    CertifyBatch { seed_ref: seed() },
    batch_policy,
    tx,
  )
}

/// A single-schedule batch whose only schedule output is `out`.
fn certify_one(out: Output) -> Bool {
  certify(batch([out]))
}

fn with_datum(d: CadenceDatum) -> Output {
  Output { ..lock(), datum: InlineDatum(d) }
}

fn with_base(base: VestingDatum) -> Output {
  with_datum(CadenceDatum { ..certified([ada(1000)]), base })
}

fn base() -> VestingDatum {
  certified([ada(1000)]).base
}

// --------------------------------------------------------------- positives

/// Golden CBOR + BLAKE2b-256 vector pinned literally for MeshJS Phase 2 parity.
const expected_seed_cbor =
  #"d8799f5820000000000000000000000000000000000000000000000000000000000000000007ff"

const expected_batch_id =
  #"6dd954d6d5c7174b748b0e6e7c8c7266825b47cc7fc4a9253a492cc0c8c682cc"

test golden_batch_id_vector() {
  cbor.serialise(seed()) == expected_seed_cbor && batch_id() == expected_batch_id
}

test certify_one_schedule() {
  certify(batch([lock()]))
}

test certify_three_schedules() {
  certify(batch([lock(), lock(), lock()]))
}

test certify_multi_asset_schedule() {
  certify_one(
    h.script_output(
      certified([ada(1000), usdm(2000)]),
      value_of(1_500_000, 2000),
    ),
  )
}

test certify_with_zero_fee() {
  certify(mint_tx([lock(), receipt(1)], params(False, 0)))
}

test certify_by_smart_wallet_creator() {
  let tx = mint_tx(
    [lock(), receipt_with(1, Script(smart_wallet_script)), fee_output(fee)],
    params(False, fee),
  )
  certify(
    Transaction {
      ..tx,
      extra_signatories: [],
      withdrawals: [Pair(Script(smart_wallet_script), 0)],
    },
  )
}

test certify_fee_split_across_outputs() {
  certify(
    mint_tx(
      [lock(), lock(), receipt(2), fee_output(fee), fee_output(fee)],
      params(False, fee),
    ),
  )
}

/// Any batch size and fee: the exact fee is accepted.
fn batch_scenario() -> Fuzzer<(Int, Int)> {
  fuzz.tuple(fuzz.int_between(1, 6), fuzz.int_between(1, 5_000_000))
}

fn batch_of(n: Int, per_schedule: Int, paid: Int) -> Bool {
  certify(
    mint_tx(
      list.concat(list.repeat(lock(), n), [receipt(n), fee_output(paid)]),
      params(False, per_schedule),
    ),
  )
}

test prop_exact_fee_accepted((n, per_schedule) via batch_scenario()) {
  batch_of(n, per_schedule, n * per_schedule)
}

/// S10 (property): one lovelace short of `N * fee` always fails.
test prop_s10_underpaid_fee((n, per_schedule) via batch_scenario()) fail {
  batch_of(n, per_schedule, n * per_schedule - 1)
}

// ------------------------------------------------------ S9 / Issue #93 lock

/// S9 / CREA-02: underfunded lock.
test s9_underfunded_schedule() fail {
  certify_one(Output { ..lock(), value: assets.from_lovelace(999) })
}

/// COLD-02: `end_time >= recovery_time` could never be cancelled.
test cold02_end_at_recovery() fail {
  certify_one(with_base(VestingDatum { ..base(), recovery_time: h.end }))
}

/// Known limit (spec §5.2 rule 4): certification only needs `end < recovery`,
/// so a 1 ms recovery window is accepted. Off-chain tools flag short windows.
test short_recovery_window_is_certified() {
  certify_one(with_base(VestingDatum { ..base(), recovery_time: h.end + 1 }))
}

test cold02_start_after_end() fail {
  certify_one(
    with_datum(
      CadenceDatum {
        ..certified([ada(1000)]),
        base: VestingDatum { ..base(), start_time: h.end + 10 },
        cliff_time: h.end + 10,
      },
    ),
  )
}

test s9_short_beneficiary_hash() fail {
  certify_one(
    with_base(VestingDatum { ..base(), beneficiary: VerificationKey(#"01") }),
  )
}

test s9_short_locker_hash() fail {
  certify_one(
    with_base(VestingDatum { ..base(), locker: VerificationKey(#"01") }),
  )
}

test s9_short_revoker_hash() fail {
  certify_one(
    with_datum(
      CadenceDatum {
        ..certified([ada(1000)]),
        revoker: Some(VerificationKey(#"01")),
      },
    ),
  )
}

test s9_vesting_script_as_beneficiary() fail {
  certify_one(
    with_base(VestingDatum { ..base(), beneficiary: Script(h.cadence_hash) }),
  )
}

test s9_vesting_script_as_locker() fail {
  certify_one(
    with_base(VestingDatum { ..base(), locker: Script(h.cadence_hash) }),
  )
}

test s9_vesting_script_as_revoker() fail {
  certify_one(
    with_datum(
      CadenceDatum {
        ..certified([ada(1000)]),
        revoker: Some(Script(h.cadence_hash)),
      },
    ),
  )
}

test s9_cert_policy_as_beneficiary() fail {
  certify_one(
    with_base(VestingDatum { ..base(), beneficiary: Script(batch_policy) }),
  )
}

test s9_cert_policy_as_locker() fail {
  certify_one(
    with_base(VestingDatum { ..base(), locker: Script(batch_policy) }),
  )
}

test s9_cert_policy_as_revoker() fail {
  certify_one(
    with_datum(
      CadenceDatum {
        ..certified([ada(1000)]),
        revoker: Some(Script(batch_policy)),
      },
    ),
  )
}

test s9_short_creator_hash() fail {
  let tx = mint_tx(
    [lock(), receipt_with(1, VerificationKey(#"01")), fee_output(fee)],
    params(False, fee),
  )
  certify(Transaction { ..tx, extra_signatories: [#"01"] })
}

test cold02_cliff_before_start() fail {
  certify_one(
    with_datum(
      CadenceDatum { ..certified([ada(1000)]), cliff_time: h.start - 1 },
    ),
  )
}

test cold02_cliff_at_end() fail {
  certify_one(
    with_datum(CadenceDatum { ..certified([ada(1000)]), cliff_time: h.end }),
  )
}

/// CREA-01: an empty bundle protects nothing.
test crea01_empty_bundle() fail {
  certify_one(with_base(VestingDatum { ..base(), vesting: [] }))
}

/// CREA-01: keys out of order.
test crea01_unsorted_bundle() fail {
  certify_one(
    h.script_output(certified([usdm(2000), ada(1000)]), value_of(1000, 2000)),
  )
}

/// CREA-01: duplicate key (not strictly ascending).
test crea01_duplicate_asset() fail {
  certify_one(
    h.script_output(certified([ada(500), ada(500)]), assets.from_lovelace(1000)),
  )
}

test crea01_zero_total() fail {
  certify_one(
    h.script_output(certified([ada(0)]), assets.from_lovelace(2_000_000)),
  )
}

/// CREA-02: an unlisted token the beneficiary could take on first claim.
test crea02_dirty_token() fail {
  certify_one(
    Output {
      ..lock(),
      value: assets.from_lovelace(1000) |> assets.add(token_policy, "JUNK", 1),
    },
  )
}

test schedule_with_reference_script() fail {
  certify_one(Output { ..lock(), reference_script: Some(#"01") })
}

test schedule_with_datum_hash() fail {
  certify_one(Output { ..lock(), datum: DatumHash(#"00") })
}

test schedule_with_wrong_batch_id() fail {
  certify_one(
    with_datum(CadenceDatum { ..certified([ada(1000)]), batch_id: #"b0" }),
  )
}

/// Schedules are found by payment credential: another stake credential at the
/// same script is still counted and checked (receipt declares 1 + fee for 1 so
/// dropping the filter would wrongly accept this tx).
test schedule_at_other_stake_address_is_checked() fail {
  let other_stake_bad = Output {
    ..lock(),
    address: from_script(h.cadence_hash)
      |> with_delegation_key(h.other_stake_key),
    value: assets.from_lovelace(999),
  }
  certify(
    mint_tx(
      [lock(), other_stake_bad, receipt(1), fee_output(fee)],
      params(False, fee),
    ),
  )
}

test certify_two_schedules_different_stakes() {
  let other_stake_ok = Output {
    ..lock(),
    address: from_script(h.cadence_hash)
      |> with_delegation_key(h.other_stake_key),
  }
  certify(batch([lock(), other_stake_ok]))
}

test no_schedule_outputs() fail {
  certify(mint_tx([receipt(0)], params(False, 0)))
}

// ---------------------------------------------------------- mint & receipt

/// The NFT must never sit inside a vesting UTxO (it would break `is_clean`).
test batch_cert_inside_vesting_utxo() fail {
  let d = certified(
    [
      ada(1000),
      VestedAsset { policy: batch_policy, name: batch_id(), total: 1 },
    ],
  )
  // A well-formed schedule that lists and holds the NFT, with no other receipt.
  let inside = h.script_output(
    d,
    assets.from_lovelace(1000) |> assets.merge(cert()),
  )
  certify(mint_tx([inside, fee_output(fee)], params(False, fee)))
}

test mint_quantity_two() fail {
  certify(
    Transaction {
      ..batch([lock()]),
      mint: assets.from_asset(batch_policy, batch_id(), 2),
    },
  )
}

test mint_wrong_name() fail {
  certify(
    Transaction {
      ..batch([lock()]),
      mint: assets.from_asset(batch_policy, #"00", 1),
    },
  )
}

test mint_extra_token() fail {
  certify(
    Transaction {
      ..batch([lock()]),
      mint: cert() |> assets.add(batch_policy, #"00", 1),
    },
  )
}

test burn_instead_of_mint() fail {
  certify(
    Transaction {
      ..batch([lock()]),
      mint: assets.from_asset(batch_policy, batch_id(), -1),
    },
  )
}

test missing_seed_input() fail {
  certify(
    Transaction {
      ..batch([lock()]),
      inputs: [key_input(creator_key, assets.from_lovelace(1_000_000_000), 8)],
    },
  )
}

test receipt_overstates_schedule_count() fail {
  certify(
    mint_tx([lock(), receipt(2), fee_output(2 * fee)], params(False, fee)),
  )
}

test receipt_understates_schedule_count() fail {
  certify(
    mint_tx(
      [lock(), lock(), receipt(1), fee_output(2 * fee)],
      params(False, fee),
    ),
  )
}

test receipt_creator_not_signing() fail {
  certify(Transaction { ..batch([lock()]), extra_signatories: [revoker_key] })
}

test receipt_with_reference_script() fail {
  certify(
    mint_tx(
      [
        lock(),
        Output { ..receipt(1), reference_script: Some(#"01") },
        fee_output(fee),
      ],
      params(False, fee),
    ),
  )
}

test receipt_with_datum_hash() fail {
  certify(
    mint_tx(
      [
        lock(),
        Output { ..receipt(1), datum: DatumHash(#"00") },
        fee_output(fee),
      ],
      params(False, fee),
    ),
  )
}

test receipt_with_wrong_batch_id() fail {
  let r = Output {
    ..receipt(1),
    datum: InlineDatum(
      BatchReceiptDatum {
        batch_id: #"00",
        schedule_count: 1,
        creator: VerificationKey(creator_key),
      },
    ),
  }
  certify(mint_tx([lock(), r, fee_output(fee)], params(False, fee)))
}

// -------------------------------------------------------------- S10 fees

/// S10: no new batches while paused.
test s10_paused_protocol() fail {
  certify(mint_tx([lock(), receipt(1), fee_output(fee)], params(True, fee)))
}

test s10_underpaid_fee() fail {
  certify(
    mint_tx(
      [lock(), lock(), receipt(2), fee_output(2 * fee - 1)],
      params(False, fee),
    ),
  )
}

test s10_fee_to_wrong_address() fail {
  certify(
    mint_tx(
      [lock(), receipt(1), key_output(creator_key, assets.from_lovelace(fee))],
      params(False, fee),
    ),
  )
}

/// S10: the receipt's min-ada cannot double as the fee, even when the receipt
/// sits at the treasury address.
test s10_receipt_min_ada_counted_as_fee() fail {
  let at_treasury = Output { ..receipt(1), address: treasury_address() }
  certify(mint_tx([lock(), at_treasury], params(False, fee)))
}

/// A receipt at the treasury is fine when the fee is paid separately.
test receipt_at_treasury_with_separate_fee() {
  let at_treasury = Output { ..receipt(1), address: treasury_address() }
  certify(mint_tx([lock(), at_treasury, fee_output(fee)], params(False, fee)))
}

test missing_settings_reference() fail {
  certify(Transaction { ..batch([lock()]), reference_inputs: [] })
}

test negative_fee_setting() fail {
  certify(mint_tx([lock(), receipt(1)], params(False, -1)))
}
