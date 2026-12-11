# Optional claim cliff for linear vesting

Draft extension to the Contracts Library v0.2.0 [linear vesting specification](https://github.com/input-output-hk/contracts-library/blob/v0.2.0/docs/vesting/spec.md).

## Semantics

A cliff is an optional earliest claim time. Before it, the beneficiary cannot claim. At the cliff, the amount accrued since `start_time` becomes claimable at once. After it, the schedule follows the existing linear formula. Recovery still opens strictly after `recovery_time`. [Reference implementation](https://github.com/input-output-hk/contracts-library-aiken/blob/v0.2.0/lib/contracts_library/vesting/linear.ak#L115)

## Datum and compatibility

Add a sibling validator, `linear_vesting_with_cliff`, with this inline datum shape:

```aiken
pub type CliffVestingDatum {
  base: VestingDatum,
  cliff_time: Option<Int>,
}
```

`None` delegates to the existing linear `Claim` rule. `Some(cliff)` uses POSIX milliseconds and must satisfy `start_time <= cliff < end_time`. Both variants use the existing `Claim` and `Cancel` redeemers and encodings. Keep the original validator, datum encoding, and SDK defaults. Existing UTxOs remain spendable through the original validator. Builders select the new script only when callers opt into the extension and use its separate blueprint, script hash, and codec.

## Claim

For `Some(cliff)`, read the finite lower bound `t` of the transaction validity interval. Require `start_time <= cliff < end_time` and `t >= cliff`, then call `linear.validate_claim(base, own_input, tx)` on the actual spent output. `None` calls the same predicate directly. That predicate checks the beneficiary, bundle, full-withdrawal boundary, and required continuation for each matching input.

The calculation always uses the original `start_time`. For an asset of original quantity `T`, a partial claim must leave at least `T - vested(T, start_time, end_time, t)` in every required continuation. Continuations preserve the entire inline datum, including the option and its value, and the full output address. Matching the actual input datum keeps cliff settings distinct when a transaction spends several instances.

## Lock and cancel

Lock builders validate the cliff bounds together with `start_time < end_time < recovery_time`, the bundle, funding, and the inline datum. Lock creation remains an off-chain operation. Claim builders check the aligned validity lower bound against the cliff before building and display the earliest eligible slot. At or after `end_time`, a valid claim may withdraw the remaining balance without a continuation.

`Cancel` delegates to `linear.validate_cancel(base, tx)`. This preserves locker authorization and allows recovery of the unclaimed balance after `recovery_time`, including when a directly funded output has an out-of-range cliff and the base schedule permits cancellation.

## Acceptance tests

Use `start = 0`, `cliff = 40`, `end = 100`, `recovery = 120`, and `T = 333` as an integer arithmetic vector. These times are validity bounds in milliseconds for validator tests. The SDK integration suite should use times aligned to ledger slots.

| Case | Expected result |
| --- | --- |
| `Claim` at `39`, `40`, and `60` | Reject at `39`. At `40`, release up to `133` and keep at least `200`. At `60`, cumulative release can reach `199`, with at least `134` remaining. |
| `Claim` at `100` | Valid full withdrawal by the beneficiary. |
| `None` | Matches the original validator's claim and cancel decisions for the same base terms and correctly encoded outputs. |
| `Some(start)` | The first eligible lower bound is `start`, when vested quantity is zero. |
| `Some(start - 1)`, `Some(end)`, or a `Claim` without a finite lower bound | Reject the claim. Lock builders reject the invalid cliff dates. |
| `Cancel` at `120` and `121` | Reject at `120`. Accept at `121` with locker authorization. Test both cliff variants. |
| Partial claims with duplicate base schedules | Each instance keeps its own continuation, with its original cliff option, full address, and required per-asset balance. |

Add an Aiken property for valid schedules and quantities. For every finite `t < cliff`, `Claim` rejects. For `cliff <= t < end`, the cliff variant accepts exactly the same remainder quantities as the base linear predicate. Add SDK codec round trips for both option variants and a golden vector for the legacy datum. The Cadence suite has examples for the cliff boundary, linear remainder, multi-asset claim, and post-recovery cancellation. [Cadence tests](../on-chain/validators/cadence_vesting.test.ak)
