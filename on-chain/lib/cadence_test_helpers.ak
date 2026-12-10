//// Shared fixtures for Cadence tests. Never used by a validator.

use aiken/interval
use cadence_types.{CadenceDatum, CadenceParams, ProtocolSettings}
use cardano/address.{
  Address, Credential, Script, VerificationKey, from_script,
  from_verification_key, with_delegation_key,
}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/vesting/types.{VestedAsset, VestingDatum}

pub const cadence_hash =
  #"99999999999999999999999999999999999999999999999999999999"

pub const beneficiary_key =
  #"11111111111111111111111111111111111111111111111111111111"

pub const smart_wallet_script =
  #"22222222222222222222222222222222222222222222222222222222"

pub const token_policy =
  #"33333333333333333333333333333333333333333333333333333333"

pub const token_name = "USDM"

pub const locker_key = #"44444444444444444444444444444444444444444444444444444444"

pub const revoker_key =
  #"55555555555555555555555555555555555555555555555555555555"

pub const settings_policy =
  #"66666666666666666666666666666666666666666666666666666666"

pub const settings_token_name = "settings"

pub const treasury_key =
  #"77777777777777777777777777777777777777777777777777777777"

pub const stake_key = #"88888888888888888888888888888888888888888888888888888888"

pub const other_stake_key =
  #"8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a"

pub const batch_policy =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

pub const creator_key = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

pub const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

// Reference schedule: start 1000, cliff 1500, end 2000, recovery 3000.
pub const start = 1000

pub const cliff = 1500

pub const end = 2000

pub const recovery = 3000

pub fn out_ref(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

/// The `cadence_vesting` address, with a stake credential so S8 is testable.
pub fn cadence_address() -> Address {
  from_script(cadence_hash) |> with_delegation_key(stake_key)
}

pub fn treasury_address() -> Address {
  from_verification_key(treasury_key)
}

pub fn ada(total: Int) -> VestedAsset {
  VestedAsset { policy: "", name: "", total }
}

pub fn usdm(total: Int) -> VestedAsset {
  VestedAsset { policy: token_policy, name: token_name, total }
}

/// Value holding `qty` lovelace and `token_qty` USDM.
pub fn value_of(qty: Int, token_qty: Int) -> Assets {
  assets.from_lovelace(qty) |> assets.add(token_policy, token_name, token_qty)
}

pub fn base(vesting: List<VestedAsset>) -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary_key),
    locker: VerificationKey(locker_key),
    vesting,
    start_time: start,
    end_time: end,
    recovery_time: recovery,
  }
}

pub fn schedule(
  vesting: List<VestedAsset>,
  revoker: Option<Credential>,
) -> CadenceDatum {
  CadenceDatum {
    base: base(vesting),
    cliff_time: cliff,
    revoker,
    batch_id: #"b0",
  }
}

/// Revocable 1000-lovelace schedule.
pub fn revocable() -> CadenceDatum {
  schedule([ada(1000)], Some(VerificationKey(revoker_key)))
}

pub fn script_output(d: CadenceDatum, value: Assets) -> Output {
  Output {
    address: cadence_address(),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

pub fn script_input(d: CadenceDatum, value: Assets, index: Int) -> Input {
  Input { output_reference: out_ref(index), output: script_output(d, value) }
}

pub fn key_output(key: ByteArray, value: Assets) -> Output {
  Output {
    address: from_verification_key(key),
    value,
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

pub fn key_input(key: ByteArray, value: Assets, index: Int) -> Input {
  Input { output_reference: out_ref(index), output: key_output(key, value) }
}

/// Frozen continuation datum Cadence expects after a `Revoke` at `upper_now`.
/// Preserves the original `cliff_time` so revocation never pulls the cliff forward.
pub fn frozen(
  d: CadenceDatum,
  vesting: List<VestedAsset>,
  frozen_end: Int,
) -> CadenceDatum {
  CadenceDatum {
    base: VestingDatum {
      ..d.base,
      vesting: vesting,
      end_time: frozen_end,
    },
    cliff_time: d.cliff_time,
    revoker: None,
    batch_id: d.batch_id,
  }
}

pub fn params(paused: Bool, fee: Int) -> CadenceParams {
  CadenceParams {
    paused,
    fee_per_schedule_lovelace: fee,
    treasury_address: treasury_address(),
  }
}

/// The Settings UTxO as a reference input carrying `p`.
pub fn settings_input(p: CadenceParams) -> Input {
  let current: Data = ProtocolSettings { params: p }
  Input {
    output_reference: out_ref(99),
    output: Output {
      address: from_script(settings_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(settings_policy, settings_token_name, 1),
      datum: InlineDatum(SettingsDatum { current, next: None, next_apply: None }),
      reference_script: None,
    },
  }
}

pub fn with_settings(tx: Transaction, p: CadenceParams) -> Transaction {
  Transaction { ..tx, reference_inputs: [settings_input(p)] }
}

/// A transaction valid from `lower` with no upper bound.
pub fn tx_after(
  lower: Int,
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: inputs,
    outputs: outputs,
    validity_range: interval.after(lower),
    extra_signatories: signatories,
  }
}

/// A transaction valid within `[lower, upper]`.
pub fn tx_between(
  lower: Int,
  upper: Int,
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: inputs,
    outputs: outputs,
    validity_range: interval.between(lower, upper),
    extra_signatories: signatories,
  }
}

/// Withdraw-0 authorization by a Smart Wallet script.
pub fn with_smart_wallet(tx: Transaction) -> Transaction {
  Transaction { ..tx, withdrawals: [Pair(Script(smart_wallet_script), 0)] }
}
