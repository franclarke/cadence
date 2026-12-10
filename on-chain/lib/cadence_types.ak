//// Cadence on-chain types and pure helpers. See `spec/cadence.md` §4–§5.

use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/transaction.{Output, OutputReference}
use contracts_library/vesting/linear
use contracts_library/vesting/types.{VestedAsset, VestingDatum}

/// Protocol parameters held in the contracts-library Settings UTxO.
pub type CadenceParams {
  /// Halts new `batch_cert` mints only; `Claim` is never paused.
  paused: Bool,
  fee_per_schedule_lovelace: Int,
  treasury_address: Address,
}

/// The Settings datum's `current` field. A single-field record encodes as
/// `Constr(0, [_])`, the shape `settings_typed` requires.
pub type ProtocolSettings {
  params: CadenceParams,
}

/// Inline datum of every `cadence_vesting` UTxO.
pub type CadenceDatum {
  /// Unmodified contracts-library vesting state.
  base: VestingDatum,
  /// POSIX ms; `base.start_time <= cliff_time < base.end_time`.
  cliff_time: Int,
  /// `None` = irrevocable; `Some(cred)` = opt-in pro-rata revoker.
  revoker: Option<Credential>,
  /// `BatchCert` asset name, or empty for an uncertified direct lock.
  batch_id: ByteArray,
}

pub type CadenceRedeemer {
  Claim
  Cancel
  Revoke
}

pub type BatchCertRedeemer {
  CertifyBatch { seed_ref: OutputReference }
}

/// Inline datum of the batch receipt output that holds the `BatchCert` NFT.
pub type BatchReceiptDatum {
  batch_id: ByteArray,
  schedule_count: Int,
  creator: Credential,
}

/// Same rule as `linear.ak`'s private `is_clean`: no reference script, and only
/// ada or assets listed in `vesting`.
pub fn is_clean_output(output: Output, vesting: List<VestedAsset>) -> Bool {
  output.reference_script == None && list.all(
    assets.flatten(output.value),
    fn(entry) {
      let (policy, name, _) = entry
      policy == assets.ada_policy_id || list.any(
        vesting,
        fn(asset) { asset.policy == policy && asset.name == name },
      )
    },
  )
}

/// What the beneficiary is owed on `Revoke` at `upper_now`, per asset:
/// `owed = max(0, input_qty - unvested)`, where `unvested = total - vested`
/// and nothing vests before `cliff_time`. Entries with `owed == 0` are dropped;
/// filtering keeps the input bundle's key order.
pub fn compute_frozen_bundle(
  vesting: List<VestedAsset>,
  input_value: Assets,
  start_time: Int,
  cliff_time: Int,
  end_time: Int,
  upper_now: Int,
) -> List<VestedAsset> {
  list.filter_map(
    vesting,
    fn(asset) {
      let vested =
        if upper_now < cliff_time {
          0
        } else {
          linear.vested_quantity(asset.total, start_time, end_time, upper_now)
        }
      let unvested = asset.total - vested
      let input_qty = assets.quantity_of(input_value, asset.policy, asset.name)
      if input_qty > unvested {
        Some(VestedAsset { ..asset, total: input_qty - unvested })
      } else {
        None
      }
    },
  )
}

/// End time of a frozen continuation: `upper_now`, kept strictly after
/// `cliff_time` so the frozen schedule stays well-formed (`start <= cliff < end`)
/// and never pulls forward the original cliff.
pub fn frozen_end_time(cliff_time: Int, upper_now: Int) -> Int {
  if upper_now > cliff_time {
    upper_now
  } else {
    cliff_time + 1
  }
}

/// Checks that a credential carries a valid 28-byte Cardano hash and does not
/// point at the spending-only `cadence_vesting` script or the minting-only
/// `batch_cert` policy (both reject withdraw-0).
pub fn is_valid_credential(
  cred: Credential,
  vesting_hash: ByteArray,
  cert_policy: ByteArray,
) -> Bool {
  when cred is {
    VerificationKey(hash) -> bytearray.length(hash) == 28
    Script(hash) ->
      bytearray.length(hash) == 28 && hash != vesting_hash && hash != cert_policy
  }
}
