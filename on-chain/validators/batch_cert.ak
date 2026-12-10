use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto
use cadence_types.{
  BatchCertRedeemer, BatchReceiptDatum, CadenceDatum, CertifyBatch,
  is_clean_output, is_valid_credential,
}
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, Output, Transaction}
use contracts_library/authorization
use contracts_library/vesting/linear
use protocol_settings

// One-shot `BatchCert` minting policy: certifies on-chain that every
// `cadence_vesting` output created in the transaction is well-formed and fully
// funded (Audit Issue #93: COLD-02, CREA-01, CREA-02), and collects the flat
// per-schedule fee from Settings. See `spec/cadence.md` §5.2.

validator batch_cert(
  cadence_vesting_hash: ByteArray,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  mint(redeemer: BatchCertRedeemer, own_policy_id: PolicyId, tx: Transaction) {
    let CertifyBatch { seed_ref } = redeemer
    let vesting_cred = Script(cadence_vesting_hash)

    // 1–2. One-shot: the seed is spent, and names the single token minted.
    expect list.any(tx.inputs, fn(i) { i.output_reference == seed_ref })
    let batch_id = crypto.blake2b_256(cbor.serialise(seed_ref))
    expect [Pair(minted_name, 1)] =
      tx.mint |> assets.tokens(own_policy_id) |> dict.to_pairs()
    expect minted_name == batch_id

    // 3. Settings: no new batches while paused.
    let params = protocol_settings.read(tx, settings_policy, settings_token_name)
    expect !params.paused

    // 4. Every schedule output is a well-formed, fully funded lock.
    let schedule_outputs =
      list.filter(
        tx.outputs,
        fn(out) { out.address.payment_credential == vesting_cred },
      )
    let n = list.length(schedule_outputs)
    expect n >= 1
    expect
      list.all(
        schedule_outputs,
        fn(out) {
          is_certifiable(out, batch_id, cadence_vesting_hash, own_policy_id)
        },
      )

    // 5. The NFT sits in a single receipt output outside the vesting script.
    expect [receipt] =
      list.filter(
        tx.outputs,
        fn(out) { assets.quantity_of(out.value, own_policy_id, batch_id) > 0 },
      )
    expect receipt.address.payment_credential != vesting_cred
    expect receipt.reference_script == None
    expect InlineDatum(raw_receipt) = receipt.datum
    expect BatchReceiptDatum { batch_id: receipt_id, schedule_count, creator }: BatchReceiptDatum =
      raw_receipt
    expect receipt_id == batch_id
    expect schedule_count == n
    expect is_valid_credential(creator, cadence_vesting_hash, own_policy_id)
    expect
      authorization.is_authorized(creator, tx.extra_signatories, tx.withdrawals)

    // 6. Fee: only plain treasury outputs count (never a schedule or the
    // receipt, so the receipt's min-ada cannot double as the fee).
    let required_fee = n * params.fee_per_schedule_lovelace
    if required_fee > 0 {
      let paid_fee =
        list.foldl(
          tx.outputs,
          0,
          fn(out, total) {
            if out.address == params.treasury_address && out.address.payment_credential != vesting_cred && assets.quantity_of(
              out.value,
              own_policy_id,
              batch_id,
            ) == 0 {
              total + assets.lovelace_of(out.value)
            } else {
              total
            }
          },
        )
      paid_fee >= required_fee
    } else {
      True
    }
  }

  else(_) {
    fail
  }
}

/// A schedule output closes COLD-02 (ordered times and valid 28-byte
/// credentials), CREA-01 (non-empty, strictly ordered bundle with positive
/// totals) and CREA-02 (clean and fully funded, no reference script), with an
/// inline `CadenceDatum` bound to this batch.
fn is_certifiable(
  out: Output,
  batch_id: ByteArray,
  cadence_vesting_hash: ByteArray,
  own_policy_id: PolicyId,
) -> Bool {
  expect InlineDatum(raw) = out.datum
  expect d: CadenceDatum = raw
  let vesting = d.base.vesting
  let revoker_ok =
    when d.revoker is {
      None -> True
      Some(cred) ->
        is_valid_credential(cred, cadence_vesting_hash, own_policy_id)
    }
  and {
    d.batch_id == batch_id,
    is_valid_credential(
      d.base.beneficiary,
      cadence_vesting_hash,
      own_policy_id,
    ),
    is_valid_credential(d.base.locker, cadence_vesting_hash, own_policy_id),
    revoker_ok,
    d.base.start_time <= d.cliff_time,
    d.cliff_time < d.base.end_time,
    d.base.end_time < d.base.recovery_time,
    vesting != [],
    linear.bundle_well_formed(vesting),
    list.all(vesting, fn(a) { a.total > 0 }),
    is_clean_output(out, vesting),
    list.all(
      vesting,
      fn(a) { assets.quantity_of(out.value, a.policy, a.name) >= a.total },
    ),
  }
}
