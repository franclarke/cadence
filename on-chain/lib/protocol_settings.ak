use cadence_types.{CadenceParams, ProtocolSettings}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// This module only *reads* the Settings UTxO. The Settings validator itself is
// not compiled here and is not in blueprint/plutus.json: it ships precompiled in
// the `@contracts-library/meshjs` npm package (`settings_typed`), which the
// off-chain component uses to deploy and update it. `batch_cert` is bound to
// that deployment's settings NFT through its parameters.

/// Read the Cadence parameters from the reference input holding the settings
/// NFT. Fails if that input is missing or malformed, or if the fee is negative.
/// `settings_policy` and `settings_token_name` must come from validator
/// parameters, never from a datum or redeemer.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> CadenceParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect ProtocolSettings { params }: ProtocolSettings = datum.current
  expect params.fee_per_schedule_lovelace >= 0
  params
}
