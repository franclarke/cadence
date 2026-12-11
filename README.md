# Cadence

**Token vesting on Cardano that anyone can check.**

Cadence locks tokens for a team, its investors and its contributors, and releases them over time, with a cliff if you want one. A company can stop a contributor's schedule when they leave without touching a single token that person already earned. Every batch gets a receipt on-chain, so anyone can open its unlock calendar and verify that the tokens are really locked, and under which rules.

It's live on Cardano Preprod. It's built on top of IOG's [Contracts Library](https://github.com/input-output-hk/contracts-library) `v0.2.0`, not as a fork of it.

[Live Preprod evidence](#it-works-on-preprod) · [Addresses and policy IDs](#deployed-on-preprod) · [Try it in 5 minutes](#try-it-in-5-minutes) · [Business model](#business-model) · [Pitch (PDF)](docs/pitch/cadence-pitch.pdf) · [Protocol spec](spec/cadence.md) · [Team](#team)

---

## The problem

Almost every token launch has the same slide: *"Team tokens locked for 12 months, then vested over 3 years."* Investors read it, the community reads it, and then everyone has to take it on faith.

Vesting sounds like a solved problem, but when you try to do it properly on Cardano you hit four questions that nobody answers well today:

1. **"Are the tokens really locked?"** A tokenomics page is a promise. The question is whether the tokens are sitting in a contract that enforces the schedule, or in a wallet that someone can empty tomorrow.
2. **"What happens when someone leaves?"** You give a contributor 4 years of vesting. They leave after 18 months. Either you can't stop the schedule at all and keep paying someone who's gone, or you can take everything back, including what they already earned. Both are bad. The first one hurts the project. The second one is unfair to the person, and they know it when they sign.
3. **"Can I have a cliff?"** Investors and teams expect one: nothing for the first year, then everything accrued so far at once, then linear. It's the most common shape in the industry.
4. **"Can someone outside check the whole allocation?"** Not one lock, the whole thing: 40 contributors, 6 investors, the advisors. Today you'd have to trust a spreadsheet, or find every UTxO by hand and hope you didn't miss one.

There's also a quieter problem underneath. If the lock transaction is built wrong (a bad datum, dates in the wrong order, less money than the schedule says), the funds can end up stuck forever. The Contracts Library spec says it plainly: *"The on-chain code does **not** validate the lock. A malformed lock could produce a UTxO whose datum does not match its value or a malformed datum (unwillingly locking the funds forever)"* ([spec §4.1](https://github.com/input-output-hk/contracts-library/blob/v0.2.0/docs/vesting/spec.md)).

## What exists today

**A multisig and a promise.** The most common setup. Tokens sit in a team wallet, the schedule lives in a doc, and the community watches the address. It works until it doesn't, and nobody can prove anything in advance.

**Tutorial and template contracts.** There are good learning resources, like the [vesting lesson](https://developers.cardano.org/docs/build/smart-contracts/lessons/07-vesting) on the Cardano developer portal and Anastasia Labs' [linear vesting](https://anastasia-labs.github.io/production-grade-dapps/linear_vesting) template. They're great starting points, but they're single contracts, not a product. There's no batch, no revocation that protects the beneficiary, and no public view of an allocation.

**IOG's Contracts Library.** This is the most serious base on Cardano right now, and it's what I built on. Its linear vesting is clean and well specified, but it makes deliberate choices that leave gaps for real-world use, and its spec says so:

| | Contracts Library linear vesting `v0.2.0` |
| :--- | :--- |
| Cliff | *"Pure linear, no cliff. A cliff might be a future, additive change."* |
| Stopping a schedule | Not possible. *"There is no clawback of unvested funds and no cancel before `recovery_time`."* |
| Lock validation | Left to the off-chain builder. The [linear vesting audit follow-up (Issue #93)](https://github.com/input-output-hk/contracts-library/issues/93) tracks the findings. |
| Many schedules at once | Each lock stands alone. Nothing ties a group of locks together or proves the group is complete. |

**Other chains.** On EVM chains, [Sablier](https://sablier.com/vesting) has cliffs and [cancelable streams](https://docs.sablier.com/concepts/protocol/stream-types), where the sender can recover only the part that hasn't streamed yet. On Solana, [Streamflow](https://streamflow.finance) offers the same, with cliff and cancel options for its streams. Sablier has published an [analysis of more than 500,000 vesting streams](https://blog.sablier.com/analyzing-500k-vesting-streams-patterns-and-insights). On those chains this is a product category with real usage, not a side feature. Cardano has a few vesting tools too, like [ADA Orca](https://adaorca.io/vest)'s token vesting, but I couldn't find one that certifies a whole allocation on-chain or lets a company stop a schedule without taking back what was already earned.

## What Cadence does

Cadence adds three things on top of Contracts Library, and keeps everything else exactly as the library does it.

### 1. Cliffs

A schedule can have a cliff. Before it, nothing can be claimed. At the cliff, everything accrued since the start becomes claimable at once. After that, the normal linear release continues. The cliff check runs first, and then Cadence calls the library's own, unmodified claim logic. The math isn't mine; it's theirs.

### 2. Fair revocation, and only if you opt in

When you create a schedule you choose who can revoke it, or nobody.

- **Irrevocable** (`revoker = None`): for investors and public allocations. Nobody can stop it.
- **Revocable**: for employees and contributors. If they leave, the revoker can stop the schedule, but the contract splits the funds itself:
  - everything the person already earned stays locked for them, in a new schedule that nobody can revoke again;
  - only the part that hadn't vested yet goes back.

An example: Alice gets 48,000 tokens over 4 years with a 1-year cliff. She leaves after 18 months, and she has already claimed 10,000.

- Vested so far: 18,000. Not vested yet: 30,000.
- Still in the contract: 38,000.
- The company gets back exactly the 30,000 that hadn't vested.
- Alice keeps the other 8,000 in a frozen schedule. They stay hers: nobody can revoke them again.
- In total she gets 18,000, exactly what she earned.

The company can't backdate the revocation to grab more, can't revoke two schedules with one payout, and can't change the frozen schedule's dates or owner. These are enforced on-chain and tested; the full list is in the [spec's threat model](spec/cadence.md#7-security-invariants--threat-model).

The revoker can also be an organization instead of one person. Cadence includes `quorum_auth`, a small script that uses the Contracts Library Smart Wallet's `WalletConfig` to require M-of-N signatures. On Preprod, a 2-of-3 quorum revoked a real schedule.

### 3. Certified batches and a public unlock calendar

You lock a whole allocation in one transaction. The same transaction mints a one-of-a-kind `BatchCert` NFT, and the minting policy checks **every** schedule in it on-chain:

- the dates are in order (`start <= cliff < end < recovery`);
- the asset list is well formed and every amount is positive;
- the output really holds at least what the schedule promises;
- the datum is inline and there's no reference script or extra junk in the output;
- every schedule points to this batch;
- the protocol fee is paid.

That closes the three lock findings from Issue #93 (`COLD-02`, `CREA-01`, `CREA-02`) for every batch that goes through Cadence.

Then anyone can paste the batch ID into the web app and see the full calendar: what's locked, what's vested, what's been claimed, what was revoked, with an explorer link for every transaction. The app doesn't trust its own database for this, because it has none. It rebuilds the batch's history from the chain, starting at the `BatchCert` mint, and only shows it as certified if every step checks out.

## Who it's for

- **Projects launching a token** that want to *prove* their team and investor locks instead of describing them.
- **Investors and communities** that want to check an allocation before they buy into the story.
- **DAOs and companies paying contributors** who need to stop a schedule when someone leaves without being unfair to them. The contracts handle ADA and any Cardano native token, stablecoins included.
- **Explorers, launchpads and token trackers** that want unlock data they can verify instead of copying it from a slide.

## Why it matters

Vesting is the part of tokenomics that decides who can sell, and when. When it's opaque, everyone pays for it in trust. When it's verifiable, a team can say "check it yourself" and mean it.

Cardano is a good place to do this properly. Every lock is a UTxO with its rules attached, so a batch can be checked from the chain, without trusting whoever runs the website. What was missing was the product layer: cliffs, fair revocation, batch checks and a calendar people can read. That's what Cadence adds.

## It works on Preprod

Everything below is a confirmed Preprod transaction. The [deployment record](off-chain/deployments/preprod.json) has all of it, and the [Preprod runbook](docs/PREPROD.md) explains how the demo was installed.

**The demo installation**, done with one command, step by step:

| Step | What happened | Transaction |
| :--- | :--- | :--- |
| Settings | The protocol config went live: unpaused, 2 ADA fee per schedule, treasury address | [ae359517…](https://preprod.cexplorer.io/tx/ae3595175cb5369103bd7ccc07a201d8e0697acf4de5799988a7bb7947b56771) |
| Quorum config | A 2-of-3 `WalletConfig`, governed by the same 2-of-3 | [78fcf686…](https://preprod.cexplorer.io/tx/78fcf68618e38de54bf1728becac64eadcfd36ace4a2233ac87894e407bd5492) |
| Smart Wallet | Launched, with `quorum_auth` registered | [ceaa1abf…](https://preprod.cexplorer.io/tx/ceaa1abf88f4cd9ae5f937b0f89b9e9812f9a86749c7dc5537a90838e1d99b1d) |
| Certified batch | 60 tADA in 3 schedules (irrevocable investor, revocable contributor, ready to claim), 6 tADA fee | [eaf769e6…](https://preprod.cexplorer.io/tx/eaf769e69b0570070205ac0147ad24eb650aed5bcfc9ff7286f44e4433b7908b) |
| Claim | The beneficiary withdrew 6.666715 tADA; the rest stayed locked | [11962aeb…](https://preprod.cexplorer.io/tx/11962aebc582f9d5b0f550950e62e60e7becc25cee7d339a7e6bac0534afb095) |
| Revoke (2-of-3) | Two quorum members revoked the contributor: 10.000680 tADA stayed frozen for the beneficiary, 19.999320 tADA went back | [862de552…](https://preprod.cexplorer.io/tx/862de5524a68db64e4101c9edc69d6b5851796ca7848b8ef3575fae84d19463c) |

**The web app with a real wallet.** I ran the full lifecycle from the browser with Lace:

| Step | What happened | Transaction |
| :--- | :--- | :--- |
| Create | Two schedules of 5 tADA each to my own wallet, 4 tADA fee | [abc304b8…](https://preprod.cexplorer.io/tx/abc304b856dd4a5262f55a461dc45069e4053a826597d0838ac7a81b96fed553) |
| Claim | 2.500304 tADA released from the first schedule; 2.499696 tADA stayed locked | [68392eab…](https://preprod.cexplorer.io/tx/68392eabf7a2f6063379c0c479c9c56aa35ce96ffbb8176a705a3c1e9826a095) |
| Revoke | The second schedule was revoked before its cliff, so all 5 tADA went back and nothing was owed | [c6019645…](https://preprod.cexplorer.io/tx/c60196453b99278bec12db8538db3c86ca0d15c25549d320d54913d0d37d4e19) |

The browser run created its own certified batch, ID `40df9c7aa985a749462a57427f9afe0e26922add4759cc6525999bc95a8d653f` (the `BatchCert` asset name, minted in the Create transaction), and both later transactions trace back to it. The [Preprod runbook](docs/PREPROD.md#browser-run-with-lace) lists these transactions too.

### Deployed on Preprod

| What | Script hash / policy ID | Address |
| :--- | :--- | :--- |
| `cadence_vesting` (spend) | `bef1f7b88116ce9ef3bccd1b409bc1d72fefd2104a36b4c44de3a9e4` | [`addr_test1wzl0raacsytva8hnhnx3ksymc8tjlm7jzp9rddxyfh36neqdmxa6c`](https://preprod.cexplorer.io/address/addr_test1wzl0raacsytva8hnhnx3ksymc8tjlm7jzp9rddxyfh36neqdmxa6c) |
| `batch_cert` (mint) | policy `aaf174498f5eb8d6f353d69e7edd86ca7bd4139ab9f1adb7767201b9` | none, it's a minting policy |
| `quorum_auth` (withdraw-0 / publish) | `8a73b141cdd4119eb9ea7d414af31dfbb74400b3076ea8378081cc68` | reward address `stake_test17z988v2peh2pr84eaf75zjhnrhamw3qqkvrka2phszquc6qra3rkw` (registered; used by the [2-of-3 revoke](https://preprod.cexplorer.io/tx/862de5524a68db64e4101c9edc69d6b5851796ca7848b8ef3575fae84d19463c)) |
| Cadence `Settings` (Contracts Library) | policy `7191d10ae5091b0d6934f6b4f4d2dbb9a083442536306cf27858453f` | [`addr_test1wpcer5g2u5y3krtfxnmtfaxjmwu6pq6yy5mrqm8j0pvy20ccvjlfu`](https://preprod.cexplorer.io/address/addr_test1wpcer5g2u5y3krtfxnmtfaxjmwu6pq6yy5mrqm8j0pvy20ccvjlfu) |
| `WalletConfig` `Settings` (Contracts Library) | policy `fc85943be76135622985b4e41071302200a5fa069c2b2059c94dfe32` | governed by the 2-of-3 native script `92c7f95d12e8cf1174068eced390bfbc21f226a8cd5b05f263520670` |
| Smart Wallet (Contracts Library) | `27bf78bb5eff840015fcb498a8e1044afe0ea0fe0035a4cdeb77e828` | [`addr_test1wqnm779mtmlcgqq4lj6f328pq390ur4qlcqrtfxdadm7s2q283dt5`](https://preprod.cexplorer.io/address/addr_test1wqnm779mtmlcgqq4lj6f328pq390ur4qlcqrtfxdadm7s2q283dt5) |
| Smart Wallet `fee_cap` (Contracts Library) | `328dcc5129899b51e460a5596eb7b582aa5442aa045e951f5bf08f99` | registered with the wallet |
| Demo batch | `BatchCert` asset name `add9bdb579ec4343db6c3ee821431b5089283bc2fde7c4d035c30b83665206c0` | open it at `/batch/<id>` in the app |

The frontend's test suite rebuilds every hash in this table from the blueprint and fails if any of them differ from the [deployment record](off-chain/deployments/preprod.json).

## Try it in 5 minutes

You need [Node.js](https://nodejs.org) 22.12 or newer, [just](https://just.systems), and [Aiken v1.1.24](https://github.com/aiken-lang/aiken/releases/tag/v1.1.24). For the strict end-to-end tests you also need [Yaci DevKit](devnet/README.md), which runs natively on Linux x64 and macOS ARM64, and through Docker Desktop or WSL2 on Windows.

```bash
git clone https://github.com/franclarke/cadence.git
cd cadence

just build                                  # contracts → blueprint → off-chain library → web app
CARDANO_INIT_REQUIRE_DEVNET=1 just test     # every test, including real transactions on a local devnet

cp frontend/.env.example frontend/.env.local  # add ONE Preprod key (Demeter or Blockfrost)
just frontend                                 # http://localhost:5173
```

On Windows PowerShell, use `Copy-Item frontend/.env.example frontend/.env.local`. The app reads Preprod through Demeter or Blockfrost; Koios isn't supported. Without a key the app still opens, but it shows the recorded demo marked as unverified. With a key, it reads everything live from Preprod. The key stays on your machine's dev server, behind a same-origin proxy, and never reaches the browser. The [frontend README](frontend/README.md) explains how.

**To run the whole lifecycle yourself**, use Lace or Eternl on Preprod with about 15 test ADA from the [faucet](https://docs.cardano.org/cardano-testnets/tools/faucet):

1. **Home** shows the demo batch, verified from the chain.
2. **Create**: click **Fill quick demo**. It creates two 5 tADA schedules to your own wallet, one already past its cliff and one revocable with a future cliff. Review it and sign.
3. **My schedules**: claim from the first one. Then revoke the second one and look at the preview first: it tells you exactly what stays frozen and what comes back.
4. Open your batch's page. Your claim and your revoke are there, linked to the certified batch.
5. **Audit** compares the script hashes the app derives with the deployed ones, and shows the live `Settings`, the quorum config and the evidence transactions.

## Tested, not just written

| Suite | Tests |
| :--- | :--- |
| Aiken (on-chain) | 150: 136 unit and 14 property tests, including negative tests for the attacks in the threat model |
| Off-chain library (Vitest) | 191 |
| Frontend (Vitest) | 43, plus a bundle check that no key or Node built-in reaches the browser |
| Yaci DevKit end to end | 16 tests with real transactions on a local chain: claim before the cliff refused, partial claims, 2-of-3 revoke, irrevocable schedule refused, underfunded schedule and underpaid fee refused, stolen `recovery_time` refused, pause blocks new batches but **never** blocks claims, cancel after recovery, a 20-schedule benchmark |

All of it passed from a fresh clone of this repository, with zero skipped tests. The [implementation plan](docs/IMPLEMENTATION_PLAN.md) records each gate.

On a local devnet, a batch of **20 schedules** fits in one transaction: 9,307 bytes (57% of the limit) and a 0.907 ADA network fee, using 29% of the memory budget. Bigger CSV imports are split into several certified batches automatically.

## How it's built

| Script | Type | What it does | Contracts Library pieces it reuses, unmodified |
| :--- | :--- | :--- | :--- |
| [`cadence_vesting`](on-chain/validators/cadence_vesting.ak) | spend | `Claim` with cliff, `Cancel` after recovery, opt-in `Revoke` | `linear.validate_claim`, `linear.validate_cancel`, `linear.vested_quantity`, `bundle_well_formed`, `is_clean` |
| [`batch_cert`](on-chain/validators/batch_cert.ak) | mint | One `BatchCert` per batch, checks every schedule, collects the fee | `Settings` (`settings_typed`), `bundle_well_formed`, `authorization.is_authorized` |
| [`quorum_auth`](on-chain/validators/quorum_auth.ak) | withdraw-0 / publish | M-of-N credential for organizational lockers and revokers | Smart Wallet `WalletConfig` and `checks.signed_m_of_n` |

```
cadence/
├── on-chain/      Aiken validators and their tests
├── off-chain/     TypeScript library (MeshJS): build, sign, verify lineage; Yaci E2E suite
├── frontend/      Web app (Vite + React, CIP-30 wallets) on Preprod
├── devnet/        Yaci DevKit local chain
├── blueprint/     The compiled contracts (CIP-57), the only bridge between on-chain and off-chain
├── spec/          The protocol specification
└── docs/          Preprod runbook, cliff proposal, pitch, implementation plan
```

The [spec](spec/cadence.md) is the source of truth. Every validator rule and every invariant is written there first, and the code follows it.

### What I wrote and what I reused

| Part | Origin |
| :--- | :--- |
| Repository scaffold: Justfiles, devnet scripts, blueprint wiring, `.env` seam | Generated by [`cardano-init`](https://github.com/input-output-hk/cardano-init) `0.6.1` (first commit). Its example `giftcard` validator was removed; `cli.ts`, `node.ts`, `settings.ts` and `protocol_settings.ak` were rewritten for Cadence |
| Linear vesting, `Settings`, Smart Wallet / `WalletConfig` | [Contracts Library](https://github.com/input-output-hk/contracts-library) `v0.2.0` (Aiken and `@contracts-library/meshjs`), used as dependencies, unmodified |
| Transactions, wallets, local chain | [MeshJS](https://meshjs.dev) `2.0.1`, CIP-30 wallets, [Yaci DevKit](https://github.com/bloxbean/yaci-devkit) |
| `cadence_vesting`, `batch_cert`, `quorum_auth` and their 150 tests | New in this hackathon |
| Off-chain library: datum codecs, builders, lineage verifier, Preprod installer, E2E suite | New |
| Web app and its Preprod key proxy | New |
| [Spec](spec/cadence.md), [cliff proposal](docs/UPSTREAM_CLIFF_PROPOSAL.md), [pitch](docs/pitch/cadence-pitch.pdf) | New |

**Giving back upstream.** The cliff is useful on its own, so I wrote it up as an [additive proposal for Contracts Library](docs/UPSTREAM_CLIFF_PROPOSAL.md): a sibling validator, compatible with existing locks, with acceptance tests in the library's style.

## Business model

The fee pays for the proof, not for the lock. The full reasoning, with numbers, is in the [pitch](docs/pitch/cadence-pitch.pdf), and the app has a [pricing page](frontend/src/pages/PricingPage.tsx) at `/pricing`.

**Who pays first.** Projects launching a token on Cardano. They already pay for vesting elsewhere: Team Finance charges about $100 per vesting contract and Bitbond $99 ([comparison](https://www.bitbond.com/resources/best-token-vesting-tools)), while [Streamflow](https://streamflow.finance) and [UNCX](https://uncx.network) take a percentage of the locked value. On Cardano a launch needs the same thing, plus something those tools don't give: a public, certified view of the whole allocation that investors can check.

**How Cadence charges.**

- **Certification fee, on-chain.** Each schedule in a certified batch pays a flat ADA fee to the protocol treasury. It's 2 ADA on Preprod to keep testing cheap. For mainnet the plan is around 25 ADA per schedule, so a typical launch with 20 to 40 schedules pays roughly 500 to 1,000 ADA once. The amount lives in a `Settings` UTxO, so it changes without redeploying anything. The admin can pause **new** batches but never claims; that's enforced on-chain and tested.
- **Paid tooling for teams that pay contributors.** Revocable schedules are payroll, not a one-off: people join and leave every month. A subscription covers hosted calendars, CSV management, alerts before cliffs and recovery dates, and exports for accounting.
- **The contracts stay open.** Anyone can lock funds in `cadence_vesting` directly and skip the fee. They just don't get the `BatchCert`, the on-chain checks or the verified calendar. What people pay for is something others can trust.

**Honest size.** Cardano's DeFi market is small today, around $39M in TVL on [DefiLlama](https://defillama.com/chain/cardano), and launches are counted in dozens a year, not thousands. Cadence won't be a big business on fees alone in year one. It becomes one if it's the default way Cardano launches and treasury-funded teams show their allocations, and the same proof layer can serve explorers, launchpads and listing sites.

## Where this can go

- **Mainnet**, after an independent audit and with a capped rollout at first.
- **A shared standard for unlock data.** Any explorer, wallet or tracker can verify a certified batch from the chain with the open-source verifier in `off-chain/`. If Cardano launches use it, "check the unlock calendar" becomes something people actually do.
- **Payroll and grants.** Revocable streams in stablecoins or native tokens, with an M-of-N revoker, fit how DAOs and treasury-funded teams already work.
- **Upstream.** If the cliff lands in Contracts Library, everyone building on it gets it for free.

## Honest limitations

- **`recovery_time` is a real deadline.** This comes from the library: after `recovery_time`, the locker can take back whatever the beneficiary left unclaimed, including vested tokens. Cadence's guarantee is exact: *before `recovery_time`, nobody can touch vested funds.* The app shows the date on every schedule, and the demo sets it months in the future.
- **"Certified" means well-formed, not generous.** `batch_cert` checks that every schedule is internally valid and funded, but it only requires `recovery_time` to be after `end_time`. A locker could certify a schedule whose recovery comes one second after the end. The app flags any schedule whose recovery window is shorter than 30 days, on the batch page and before signing.
- **The lock's stake credential is free.** Certified outputs pay to the vesting script, but the batch creator chooses the stake part of that address, so the locker can earn staking rewards on locked ADA. The app shows it on each schedule.
- **Certification is verified by lineage.** Anyone can send funds to the vesting address without going through `batch_cert`. Those locks still follow the vesting rules, but they aren't certified. The app follows the chain from the `BatchCert` mint and marks anything it can't prove as not certified.
- **Batch size.** About 20 schedules per transaction. Larger allocations become several batches.
- **Pre-release dependency.** Contracts Library `v0.2.0` is a pre-release, and Cadence hasn't had an external audit yet. Preprod only for now.
- **The demo quorum is a demo.** The three 2-of-3 keys on Preprod come from one test wallet. They show the mechanics, not independent custody.
- **The key proxy runs with the dev server.** `just frontend` and `vite preview` include it. A static host serving only `dist/` shows the recorded demo, unverified.

## Team

Solo entry by **Francisco Clarke** ([@franclarke](https://github.com/franclarke)): protocol design, contracts, off-chain library, web app and business model.

## How I built it

I started from the [`cardano-init`](https://github.com/input-output-hk/cardano-init) scaffold with Contracts Library and Yaci DevKit, and kept its rules: the blueprint is the only bridge between on-chain and off-chain, and every component builds and tests on its own.

The process was spec first, then failing tests, then code. I worked with AI coding agents. One wrote code from the spec and tests, and a separate one reviewed every milestone, trying to break it. The reviews found real issues, like a CSV value that could turn a revocable schedule into an irrevocable one, and each fix shipped with a test. The setup is described in [docs/HARNESS.md](docs/HARNESS.md).
