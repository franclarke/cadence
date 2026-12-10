use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate, RegisterCredential, UnregisterCredential}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/checks

// Organizational M-of-N credential for Cadence (spec §5.3). A schedule's
// `revoker` (or `locker` / batch `creator`) set to `Script(quorum_auth_hash)`
// is satisfied by a withdraw-0 of this script, which succeeds only when at
// least `threshold` of the `members` in the `WalletConfig` Settings reference
// input signed the transaction. It never looks at a Smart Wallet UTxO, so a
// wallet `Deposit` (which needs no member signature) cannot satisfy it.

validator quorum_auth(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  withdraw(_redeemer: Data, _account: Credential, tx: Transaction) {
    checks.signed_m_of_n(tx, settings_policy, settings_token_name)
  }

  // Registration is free (the withdraw-0 convention needs it once);
  // deregistration needs the quorum; any other certificate is refused.
  publish(_redeemer: Data, cert: Certificate, tx: Transaction) {
    when cert is {
      RegisterCredential { .. } -> True
      UnregisterCredential { .. } ->
        checks.signed_m_of_n(tx, settings_policy, settings_token_name)
      _ -> False
    }
  }

  else(_) {
    fail
  }
}
