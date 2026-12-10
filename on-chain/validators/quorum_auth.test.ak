use cadence_test_helpers.{
  beneficiary_key, locker_key, out_ref, revoker_key, settings_policy,
  settings_token_name, smart_wallet_script,
}
use cardano/address.{Script, from_script}
use cardano/assets
use cardano/certificate.{
  AlwaysAbstain, Certificate, DelegateCredential, DelegateVote,
  RegisterCredential, UnregisterCredential,
}
use cardano/script_context.{ScriptContext, Spending}
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/smart_wallet/types.{WalletConfig} as wallet_types
use quorum_auth

// The 2-of-3 organizational revoker: members A, B, C.
const member_a = beneficiary_key

const member_b = locker_key

const member_c = revoker_key

const outsider = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const own_hash = #"ab0123456789abcdef0123456789abcdef0123456789abcdef012345"

fn config_input(members: List<ByteArray>, threshold: Int) -> Input {
  let current: Data = WalletConfig { members, threshold }
  Input {
    output_reference: out_ref(98),
    output: Output {
      address: from_script(settings_policy),
      value: assets.from_lovelace(3_000_000)
        |> assets.add(settings_policy, settings_token_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

fn signed_by(
  signers: List<ByteArray>,
  members: List<ByteArray>,
  threshold: Int,
) -> Transaction {
  Transaction {
    ..placeholder,
    reference_inputs: [config_input(members, threshold)],
    extra_signatories: signers,
  }
}

fn tx(signers: List<ByteArray>) -> Transaction {
  signed_by(signers, [member_a, member_b, member_c], 2)
}

fn withdraw(t: Transaction) -> Bool {
  quorum_auth.quorum_auth.withdraw(
    settings_policy,
    settings_token_name,
    Void,
    Script(own_hash),
    t,
  )
}

fn publish(cert: Certificate, t: Transaction) -> Bool {
  quorum_auth.quorum_auth.publish(
    settings_policy,
    settings_token_name,
    Void,
    cert,
    t,
  )
}

// ----------------------------------------------------------------- withdraw

test withdraw_two_of_three() {
  withdraw(tx([member_a, member_c]))
}

test withdraw_three_of_three() {
  withdraw(tx([member_c, member_b, member_a]))
}

test withdraw_quorum_with_outsider_cosigner() {
  withdraw(tx([outsider, member_b, member_c]))
}

// The Smart Wallet `Deposit` path needs 0 member signatures; quorum_auth never
// accepts that.
test withdraw_zero_of_three() fail {
  withdraw(tx([]))
}

test withdraw_one_of_three() fail {
  withdraw(tx([member_b]))
}

test withdraw_duplicate_member_counts_once() fail {
  withdraw(tx([member_a, member_a, outsider]))
}

test withdraw_only_outsiders() fail {
  withdraw(tx([outsider, smart_wallet_script]))
}

test withdraw_without_config_reference_input() fail {
  withdraw(Transaction { ..tx([member_a, member_b]), reference_inputs: [] })
}

// The config spent as a regular input does not count: it must be referenced.
test withdraw_config_spent_not_referenced() fail {
  let t = tx([member_a, member_b])
  withdraw(
    Transaction { ..t, inputs: t.reference_inputs, reference_inputs: [] },
  )
}

test withdraw_zero_threshold() fail {
  withdraw(signed_by([member_a, member_b, member_c], [member_a, member_b], 0))
}

test withdraw_negative_threshold() fail {
  withdraw(signed_by([member_a, member_b, member_c], [member_a, member_b], -1))
}

// Duplicated members do not raise the count: 3 > 2 unique members.
test withdraw_threshold_above_unique_members() fail {
  withdraw(
    signed_by([member_a, member_b, member_c], [member_a, member_b, member_a], 3),
  )
}

// ------------------------------------------------------------------ publish

test publish_register_needs_no_quorum() {
  publish(
    RegisterCredential { credential: Script(own_hash), deposit: Never },
    tx([]),
  )
}

test publish_unregister_with_quorum() {
  publish(
    UnregisterCredential { credential: Script(own_hash), refund: Never },
    tx([member_a, member_b]),
  )
}

test publish_unregister_without_quorum() fail {
  publish(
    UnregisterCredential { credential: Script(own_hash), refund: Never },
    tx([member_a]),
  )
}

test publish_delegate_rejected() fail {
  publish(
    DelegateCredential {
      credential: Script(own_hash),
      delegate: DelegateVote { delegate_representative: AlwaysAbstain },
    },
    tx([member_a, member_b, member_c]),
  )
}

// ---------------------------------------------------------------- fallback

test spend_rejected() fail {
  quorum_auth.quorum_auth.else(
    settings_policy,
    settings_token_name,
    ScriptContext {
      transaction: tx([member_a, member_b, member_c]),
      redeemer: Void,
      info: Spending { output: out_ref(0), datum: None },
    },
  )
}
