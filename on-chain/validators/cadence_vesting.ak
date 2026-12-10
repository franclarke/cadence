use aiken/collection/list
use aiken/interval.{Finite}
use cadence_types.{
  CadenceDatum, CadenceRedeemer, Cancel, Claim, Revoke, compute_frozen_bundle,
  frozen_end_time, is_clean_output,
}
use cardano/assets
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction}
use contracts_library/authorization
use contracts_library/vesting/linear
use contracts_library/vesting/types.{VestingDatum}

// Cliff-capable, opt-in revocable linear vesting. `Claim` and `Cancel` compose
// the unmodified contracts-library `linear` checks; `Revoke` freezes whatever
// the beneficiary is owed in an irrevocable continuation. See
// `spec/cadence.md` §5.1.

validator cadence_vesting {
  spend(
    datum_opt: Option<CadenceDatum>,
    redeemer: CadenceRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum_opt
    expect Some(own_input) =
      list.find(tx.inputs, fn(i) { i.output_reference == own_ref })
    let own = own_input.output
    when redeemer is {
      Claim -> {
        expect datum.base.start_time <= datum.cliff_time
        expect datum.cliff_time < datum.base.end_time
        expect Finite(now_lower) = tx.validity_range.lower_bound.bound_type
        expect now_lower >= datum.cliff_time
        linear.validate_claim(datum.base, own, tx)
      }
      Cancel -> linear.validate_cancel(datum.base, tx)
      Revoke -> validate_revoke(datum, own, tx)
    }
  }

  else(_) {
    fail
  }
}

fn validate_revoke(datum: CadenceDatum, own: Output, tx: Transaction) -> Bool {
  let CadenceDatum { base, cliff_time, revoker, batch_id } = datum

  // 1. Opt-in authorization.
  expect Some(revoker_cred) = revoker
  expect
    authorization.is_authorized(
      revoker_cred,
      tx.extra_signatories,
      tx.withdrawals,
    )

  // 2. Schedule and bundle sanity.
  expect base.start_time <= cliff_time
  expect cliff_time < base.end_time
  expect base.end_time < base.recovery_time
  expect linear.bundle_well_formed(base.vesting)
  expect InlineDatum(_) = own.datum

  // 3. Exactly one input from this script (anti double-satisfaction).
  let script_input_count =
    list.count(
      tx.inputs,
      fn(i) {
        i.output.address.payment_credential == own.address.payment_credential
      },
    )
  expect script_input_count == 1

  // 4. Pessimistic time: the latest possible "now", strictly before the end.
  expect Finite(upper_now) = tx.validity_range.upper_bound.bound_type
  expect upper_now < base.end_time

  // 5. What the beneficiary is owed.
  let frozen_vesting =
    compute_frozen_bundle(
      base.vesting,
      own.value,
      base.start_time,
      cliff_time,
      base.end_time,
      upper_now,
    )

  // 6. Freeze it in an irrevocable continuation, unless nothing is owed.
  // Require 0 or 1 output at this script's payment credential so `Revoke`
  // preserves unambiguous 1-to-1 lineage and cannot spawn stray schedule UTxOs.
  let script_outputs =
    list.filter(
      tx.outputs,
      fn(out) {
        out.address.payment_credential == own.address.payment_credential
      },
    )
  when frozen_vesting is {
    [] -> script_outputs == []
    _ -> {
      expect [out] = script_outputs
      let expected_datum: Data =
        CadenceDatum {
          base: VestingDatum {
            ..base,
            vesting: frozen_vesting,
            end_time: frozen_end_time(cliff_time, upper_now),
          },
          cliff_time,
          revoker: None,
          batch_id,
        }
      // `is_clean_output` also rejects a reference script.
      out.address == own.address && out.datum == InlineDatum(expected_datum) && is_clean_output(
        out,
        frozen_vesting,
      ) && list.all(
        frozen_vesting,
        fn(a) { assets.quantity_of(out.value, a.policy, a.name) >= a.total },
      )
    }
  }
}
