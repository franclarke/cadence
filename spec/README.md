# Protocol specification

This folder holds the **specification** of **Cadence**: what the protocol
does and why it is safe, written as plain text (Markdown) for people to read.
Nothing in it is executed or built.

Use it to design a change before writing validators, and to review changes
against: if the code and the spec disagree, one of them is wrong.

## Conventions

- One document per protocol or feature.
- Each document describes **actors**, **assets**, **validators** (parameters,
  datum, redeemer, and the rules they enforce), **transactions** (inputs,
  outputs, mint), and the **invariants** the protocol must keep.
- Keep the spec in step with the code: every change to a validator updates its
  spec in the same commit.

## Documents

- [`cadence.md`](cadence.md): **Cadence** — cliff-capable, opt-in pro-rata
  revocable token vesting with on-chain batch lock certification (`batch_cert`),
  `Settings`-governed fees, and `Smart Wallet` M-of-N treasury integration.
- [`giftcard.md`](giftcard.md): original `cardano-init` worked example (to be
  removed once replaced by Cadence in Phase 1).
