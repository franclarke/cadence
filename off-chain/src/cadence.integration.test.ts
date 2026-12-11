import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  guard,
  mint,
  MeshWallet,
  type NativeScript,
  type NetworkInput,
  output,
  type PartEntry,
  referenceInput,
  resolveNativeScriptHash,
  spend,
  TxBuildError,
  TxBuilder,
  type UTxO,
  validity,
  YaciProvider,
} from "@meshsdk/core";
import {
  closeParts,
  type Credential,
  invokeWithdrawalScript,
  proposeParts,
  vestedQuantity,
  type VestedAsset,
  type WalletConfig,
  walletConfigToData,
  walletDepositParts,
} from "@contracts-library/meshjs";
import { beforeAll, describe, expect, it } from "vitest";

import {
  batchReceiptDatumToData,
  CadenceContract,
  type CadenceDatum,
  cadenceDatumToData,
  cadenceRevokeRedeemer,
  certifyBatchRedeemer,
  computeBatchId,
  computeFrozenBundle,
  decodeBatchReceiptDatum,
  decodeCadenceDatum,
  frozenDatum,
  hasBundledBlueprint,
  type ScheduleInput,
} from "./cadence.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import {
  type CadenceParams,
  chainTime,
  findSettingsUtxo,
  launchSettings,
  ProtocolSettings,
  type SettingsDeployment,
} from "./settings.js";
import {
  findWalletUtxo,
  governanceAuthorizerParts,
  isStakeScriptRegistered,
  launchSmartWallet,
  launchWalletConfig,
  quorumAuthorizerParts,
  quorumGovernanceCredential,
  registerGovernanceScript,
  type SmartWalletDeployment,
  type SmartWalletScripts,
} from "./smart-wallet.js";

// End-to-end suite against a real local devnet (Yaci DevKit). It runs when
// INDEXER_URL is set (../.env or the environment) and a blueprint is bundled.
// Without them it skips, so `just test` stays green with no devnet, unless
// CARDANO_INIT_REQUIRE_DEVNET is set: then a missing devnet or blueprint is a
// failing test, never a silent skip. Every confirmed tx hash is logged.
//
// Negative cases prove script rejection, not a client-side guard: the
// transaction is built past the builder's guards (`force`, or raw parts), the
// Plutus evaluation must fail (EVALUATION_FAILED on the failing script), and
// the devnet node's own evaluator must reject the same transaction.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && !canRun) {
  describe("Cadence on a Yaci devnet (required by CARDANO_INIT_REQUIRE_DEVNET)", () => {
    it("has a devnet and a bundled blueprint", () => {
      const why = [
        indexerUrl === "" ? "INDEXER_URL is empty (start Yaci DevKit and set it)" : null,
        hasBundledBlueprint() ? null : "no blueprint is bundled (build the on-chain component first)",
      ].filter(Boolean);
      throw new Error(`The devnet E2E suite cannot run: ${why.join("; ")}.`);
    });
  });
}

const ADA = 1_000_000n;
const SECOND = 1000;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lovelaceOf = (u: UTxO) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0);
const quantityOf = (u: UTxO, unit: string) =>
  BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? 0);
const keyOf = (address: string): Credential => ({ kind: "key", hash: deserializeAddress(address).pubKeyHash });
const ada = (total: bigint): VestedAsset => ({ policyId: "", assetName: "", total });
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));

/** Messages of the builders' client-side guards: an on-chain rejection never carries them. */
const LOCAL_GUARD = /cliff \(|irrevocable|protocol is paused|only possible after recovery_time|upper bound after|must be authorized|WalletConfig settings not found/i;

type Party = { wallet: MeshWallet; address: string; key: Credential };

(canRun ? describe : describe.skip)("Cadence on a Yaci devnet", () => {
  const provider = new YaciProvider(indexerUrl, adminUrl);
  let network: NetworkInput;
  let admin: Party; // settings owner, batch creator, locker, key revoker, member A
  let alice: Party; // beneficiary
  let memberB: Party;
  let memberC: Party;
  let treasury: string;
  let settings: ProtocolSettings;
  let adminCadence: CadenceContract;
  let aliceCadence: CadenceContract;
  const txLog: string[] = [];

  async function party(fundAda: string[]): Promise<Party> {
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    for (const amount of fundAda) await provider.addressTopup(address, amount);
    for (let i = 0; i < 60 && fundAda.length > 0; i++) {
      if ((await provider.fetchAddressUTxOs(address)).length >= fundAda.length) break;
      await wait(SECOND);
    }
    return { wallet, address, key: keyOf(address) };
  }

  /** Sign (payer + extra signers), submit, wait for inclusion, log. */
  async function submit(label: string, built: BuiltTx, extraSigners: MeshWallet[] = []): Promise<string> {
    await built.sign();
    if (extraSigners.length > 0) await built.sign({ signers: extraSigners });
    await built.submit();
    await waitForTx(provider, built.txHash);
    const line = `${label}: ${built.txHash} (${built.tx.length / 2} bytes, fee ${built.fee})`;
    txLog.push(line);
    console.log(`  ✓ ${line}`);
    return built.txHash;
  }

  /**
   * The build must fail in Plutus evaluation (not in a client-side guard), on
   * a script of kind `part`, and the devnet node's evaluator must reject the
   * very transaction the builder evaluated.
   */
  async function expectOnChainFailure(
    label: string,
    attempt: Promise<unknown>,
    part: "spend" | "mint" | "withdrawal",
  ): Promise<void> {
    const error = await attempt.then(
      () => {
        throw new Error(`${label}: expected a script rejection, but the transaction built`);
      },
      (e: unknown) => e,
    );
    const message = error instanceof Error ? error.message : String(error);
    expect(message, `${label}: rejected by a client-side guard`).not.toMatch(LOCAL_GUARD);
    if (!TxBuildError.is(error, "EVALUATION_FAILED")) {
      throw new Error(`${label}: expected EVALUATION_FAILED, got ${message}`);
    }
    const failures = error.details.failures;
    expect(failures.map((f) => f.part), `${label}: failing scripts`).toContain(part);
    const node = await nodeEvaluate(error.details.tx);
    expect(node.ok, `${label}: the node's evaluator accepted the transaction`).toBe(false);
    // 3010: "some scripts terminated with error(s)", not a decoding or ledger-rule failure.
    expect(node.code, `${label}: the node rejected it before running scripts: ${node.raw}`).toBe(3010);
    expect(node.failedPurposes, `${label}: scripts the node saw fail`).toContain(part === "withdrawal" ? "withdraw" : part);
    const line =
      `${label}: rejected (builder: ${failures.map((f) => `${f.part} ${f.tag}:${f.index}`).join(", ")}; ` +
      `node: ${node.code} ${node.failedPurposes.join(", ")})`;
    txLog.push(line);
    console.log(`  ✗ ${line}`);
  }

  /**
   * The devnet node's own evaluator (Yaci's Ogmios `EvaluateTx`), called
   * directly: Mesh's `YaciProvider.evaluateTx` throws on any successful
   * evaluation that includes a `withdraw:N` redeemer, so it cannot tell an
   * acceptance from a rejection here.
   */
  async function nodeEvaluate(
    txHex: string,
  ): Promise<{ ok: boolean; code?: number; failedPurposes: string[]; raw: string }> {
    const response = await fetch(new URL("utils/txs/evaluate", indexerUrl.endsWith("/") ? indexerUrl : `${indexerUrl}/`), {
      method: "POST",
      headers: { "Content-Type": "application/cbor" },
      body: txHex,
    });
    const raw = await response.text();
    // A rejection comes back as HTTP 400 whose `message` is the Ogmios response, as a string.
    let body = JSON.parse(raw) as { result?: Record<string, unknown>; message?: unknown };
    if (!body.result && typeof body.message === "string") body = JSON.parse(body.message) as typeof body;
    const result = body.result ?? {};
    if (response.ok && result.EvaluationResult && typeof result.EvaluationResult === "object") {
      return { ok: true, failedPurposes: [], raw };
    }
    const failure = result.EvaluationFailure as
      | { code?: number; data?: { validator?: { purpose?: string } }[] }
      | undefined;
    if (!failure) throw new Error(`Unexpected node evaluation response: ${raw}`);
    const failedPurposes = (Array.isArray(failure.data) ? failure.data : []).map((d) => d.validator?.purpose ?? "?");
    return { ok: false, code: failure.code, failedPurposes, raw };
  }

  /** Submit signed CBOR straight to the devnet node; a refusal carries the ledger's own reason. */
  async function nodeSubmit(signedTxHex: string): Promise<{ ok: boolean; raw: string }> {
    const response = await fetch(new URL("tx/submit", indexerUrl.endsWith("/") ? indexerUrl : `${indexerUrl}/`), {
      method: "POST",
      headers: { "Content-Type": "application/cbor" },
      body: Buffer.from(signedTxHex, "hex"),
    });
    return { ok: response.ok, raw: await response.text() };
  }

  /** The node evaluator accepts a transaction the builder evaluated: the positive control. */
  async function expectNodeAccepts(built: BuiltTx): Promise<void> {
    const node = await nodeEvaluate(built.tx);
    expect(node.ok, `node rejected the control transaction: ${node.raw}`).toBe(true);
  }

  async function outputsOf(txHash: string): Promise<UTxO[]> {
    return provider.fetchUTxOs(txHash);
  }

  /** The schedule outputs a tx created at the vesting address. */
  async function schedulesOf(txHash: string, contract: CadenceContract) {
    const vesting = contract.getScripts().vestingHash;
    return (await outputsOf(txHash))
      .filter((u) => deserializeAddress(u.output.address).scriptHash === vesting)
      .sort((a, b) => a.input.outputIndex - b.input.outputIndex);
  }

  async function waitForChain(time: number) {
    await waitUntil(provider, time + SECOND);
  }

  async function changeSettings(label: string, params: CadenceParams) {
    const proposal = await settings.proposeParams(params);
    await submit(`propose ${label}`, proposal.built);
    await waitForChain(proposal.applyAfter);
    await submit(`apply ${label}`, await settings.apply());
    expect((await settings.read()).params).toEqual(params);
  }

  async function setPaused(paused: boolean) {
    const { params } = await settings.read();
    await changeSettings(`paused=${paused}`, { ...params, paused });
  }

  const schedule = (over: Partial<ScheduleInput> & Pick<ScheduleInput, "startTime">): ScheduleInput => ({
    beneficiary: alice.key,
    locker: admin.key,
    revoker: admin.key,
    vesting: [ada(10n * ADA)],
    cliffTime: over.startTime,
    endTime: over.startTime + 300 * SECOND,
    recoveryTime: over.startTime + 600 * SECOND,
    ...over,
  });

  /**
   * A one-schedule `batch_cert` mint built from raw parts, so it can break a
   * rule the library builder never breaks: `fund` locks less than the total
   * (S9), `fee` pays the treasury less than required (S10).
   */
  async function rawBatch(opts: { fund: (total: bigint) => bigint; fee: bigint }) {
    const { utxo: settingsUtxo } = await adminCadence.readSettings();
    const { vestingAddress, certPolicyScript, certPolicyId } = adminCadence.getScripts();
    const builder = new TxBuilder({ network, provider });
    const { utxos } = await builder.readPayer(admin.wallet);
    const seed = utxos[0]!;
    const seedRef = { txHash: seed.txHash, outputIndex: seed.outputIndex };
    const batchId = computeBatchId(seedRef);
    const now = adminCadence.alignedTime(await chainTime(provider));
    const total = 10n * ADA;
    const datum: CadenceDatum = {
      base: {
        beneficiary: alice.key,
        locker: admin.key,
        vesting: [ada(total)],
        startTime: now,
        endTime: now + 300 * SECOND,
        recoveryTime: now + 600 * SECOND,
      },
      cliffTime: now,
      revoker: null,
      batchId,
    };
    return builder.build(
      [
        spend.pubKey({ utxo: seed }),
        referenceInput({ utxo: settingsUtxo }),
        mint.plutus({
          script: certPolicyScript,
          redeemer: { data: certifyBatchRedeemer(seedRef) },
          assets: { [batchId]: 1n },
        }),
        output({
          address: vestingAddress,
          value: { lovelace: opts.fund(total) },
          datum: { type: "inline", data: cadenceDatumToData(datum) },
        }),
        output({
          address: admin.address,
          value: { [certPolicyId + batchId]: 1n },
          datum: {
            type: "inline",
            data: batchReceiptDatumToData({ batchId, scheduleCount: 1, creator: admin.key }),
          },
        }),
        output({ address: treasury, value: { lovelace: opts.fee } }),
        guard.pubKey({ keyHash: admin.key.hash }),
      ],
      { payer: admin.wallet },
    );
  }

  /**
   * A key-revoker `Revoke` built from raw parts, whose frozen continuation
   * datum `tamper` may alter (S6). Untampered, it is exactly what the
   * validator requires.
   */
  async function rawRevoke(utxo: UTxO, tamper: (frozen: CadenceDatum) => CadenceDatum) {
    const datum = decodeCadenceDatum(utxo.output.plutusData!);
    const upperNow = adminCadence.alignedTime((await chainTime(provider)) + 20 * SECOND);
    const owed = computeFrozenBundle(
      datum.base.vesting,
      utxo.output.amount,
      datum.base.startTime,
      datum.cliffTime,
      datum.base.endTime,
      upperNow,
    );
    expect(owed).toHaveLength(1);
    const frozen = tamper(frozenDatum(datum, owed, upperNow));
    return new TxBuilder({ network, provider }).build(
      [
        spend.plutus({
          utxo,
          script: adminCadence.getScripts().vestingScript,
          redeemer: { data: cadenceRevokeRedeemer() },
        }),
        validity({ until: upperNow }),
        output({
          address: utxo.output.address,
          value: { lovelace: owed[0]!.total },
          datum: { type: "inline", data: cadenceDatumToData(frozen) },
        }),
        guard.pubKey({ keyHash: admin.key.hash }),
      ],
      { payer: admin.wallet },
    );
  }

  // Batch A (created in step 2).
  let t0: number;
  let batchA: { txHash: string; batchId: string; schedules: UTxO[]; datums: CadenceDatum[] };
  let tokenUnit: string;

  beforeAll(async () => {
    // One at a time: the devnet faucet refuses concurrent topups.
    admin = await party(["10", "20000", "20000"]);
    alice = await party(["10", "1000"]);
    memberB = await party(["10", "100"]);
    memberC = await party(["10", "100"]);
    treasury = (await party([])).address;
    network = await resolveNetwork({ network: "preprod", provider: { kind: "yaci", url: indexerUrl } }, provider);
  }, 180_000);

  it("1. launches Settings (unpaused, 2 ADA per schedule, treasury)", async () => {
    const params: CadenceParams = { paused: false, feePerScheduleLovelace: 2n * ADA, treasuryAddress: treasury };
    const launch = await launchSettings({ provider, wallet: admin.wallet, network, params, applyDelay: 0 });
    await submit("settings launch", launch.built);
    settings = new ProtocolSettings({
      provider,
      wallet: admin.wallet,
      network,
      deployment: launch.deployment,
      proposeTtlMs: 15 * SECOND,
    });
    expect(await settings.read()).toEqual({ params, pending: null });
    adminCadence = new CadenceContract({ provider, network, wallet: admin.wallet, settings: settings.ref });
    aliceCadence = new CadenceContract({ provider, network, wallet: alice.wallet, settings: settings.ref });

    // A mock token for the native-token schedule, under the admin's key.
    const policy: NativeScript = { type: "sig", keyHash: admin.key.hash };
    const tokenName = "4d4f434b"; // "MOCK"
    tokenUnit = resolveNativeScriptHash(policy) + tokenName;
    const builder = new TxBuilder({ network, provider });
    await submit(
      "mint mock token",
      await builder.build([mint.native({ script: policy, assets: { [tokenName]: 1_000_000n } })], {
        payer: admin.wallet,
      }),
    );
  }, 180_000);

  it("2. certifies a batch of 3 schedules, pays 6 ADA to the treasury, and verifies lineage", async () => {
    t0 = adminCadence.alignedTime(await chainTime(provider));
    const { built, batchId, feeLovelace, requiredFeeLovelace, certPolicyId, datums } = await adminCadence.createCertifiedBatch([
      // Irrevocable investor with a cliff.
      schedule({ startTime: t0, cliffTime: t0 + 30 * SECOND, revoker: null, vesting: [ada(20n * ADA)] }),
      // Revocable contributor with a cliff, short so it can be revoked mid-way.
      schedule({ startTime: t0, cliffTime: t0 + 30 * SECOND, endTime: t0 + 150 * SECOND, vesting: [ada(50n * ADA)] }),
      // Revocable native-token schedule (min-ADA added by the builder).
      schedule({
        startTime: t0,
        cliffTime: t0 + 30 * SECOND,
        vesting: [{ policyId: tokenUnit.slice(0, 56), assetName: tokenUnit.slice(56), total: 1000n }],
      }),
    ]);
    expect(requiredFeeLovelace).toBe(6n * ADA);
    expect(feeLovelace).toBe(6n * ADA);
    const txHash = await submit("create batch A (3 schedules)", built);

    const outs = await outputsOf(txHash);
    const receipt = outs.find((u) => quantityOf(u, certPolicyId + batchId) === 1n);
    expect(receipt, "BatchCert NFT in a receipt output").toBeDefined();
    expect(decodeBatchReceiptDatum(receipt!.output.plutusData!)).toEqual({
      batchId,
      scheduleCount: 3,
      creator: admin.key,
    });
    const fee = outs.filter((u) => u.output.address === treasury);
    expect(fee.reduce((s, u) => s + lovelaceOf(u), 0n)).toBe(6n * ADA);

    const schedules = await schedulesOf(txHash, adminCadence);
    expect(schedules).toHaveLength(3);
    for (const [index, datum] of datums.entries()) {
      const builtOutput = built.outputs.find((o) => o.label === `schedule:${index}`);
      expect(builtOutput).toBeDefined();
      const onChain = schedules.find((u) => u.input.outputIndex === builtOutput?.outputIndex);
      expect(onChain?.output.plutusData).toBeDefined();
      expect(decodeCadenceDatum(onChain!.output.plutusData!)).toEqual(datum);
    }
    for (const u of schedules) expect(u.output.amount.some((a) => a.unit === certPolicyId + batchId)).toBe(false);
    expect(quantityOf(schedules[2]!, tokenUnit)).toBe(1000n);
    batchA = { txHash, batchId, schedules, datums: schedules.map((u) => decodeCadenceDatum(u.output.plutusData!)) };

    const lineage = await adminCadence.fetchBatchLineage(batchId);
    expect(lineage.certified).toBe(true);
    expect(lineage.mintTxHash).toBe(txHash);
    expect(lineage.schedules.map((s) => [s.certified, s.status])).toEqual([
      [true, "active"],
      [true, "active"],
      [true, "active"],
    ]);
  }, 180_000);

  it("S9 + S10: batch_cert rejects an underfunded schedule and an underpaid fee on-chain", async () => {
    // Control: the raw builder, fully funded with the full fee, evaluates.
    const ok = await rawBatch({ fund: (total) => total, fee: 2n * ADA });
    await expectNodeAccepts(ok);
    await expectOnChainFailure(
      "S9 underfunded schedule (5 of 10 ADA locked)",
      rawBatch({ fund: (total) => total / 2n, fee: 2n * ADA }),
      "mint",
    );
    await expectOnChainFailure(
      "S10 underpaid fee (2 ADA - 1 lovelace)",
      rawBatch({ fund: (total) => total, fee: 2n * ADA - 1n }),
      "mint",
    );
  }, 120_000);

  it("3. S1: rejects a claim before the cliff", async () => {
    const [, contributor] = batchA.schedules;
    await expect(aliceCadence.claimSchedule(contributor!)).rejects.toThrow(/cliff/);
    // Forced past the client-side guard, the validator rejects it.
    await expectOnChainFailure(
      "S1 claim before the cliff (forced)",
      aliceCadence.claimSchedule(contributor!, { force: true }),
      "spend",
    );
  }, 60_000);

  let claimed: UTxO; // the contributor's continuation after a partial claim

  it("4. after the cliff, Alice claims part of the contributor schedule", async () => {
    await waitForChain(t0 + 30 * SECOND);
    const [, contributor] = batchA.schedules;
    const { built, remainder, validFrom } = await aliceCadence.claimSchedule(contributor!);
    expect(validFrom).toBeGreaterThanOrEqual(t0 + 30 * SECOND);
    expect(remainder).toHaveLength(1);
    const txHash = await submit("partial claim (contributor)", built);
    const [cont] = await schedulesOf(txHash, aliceCadence);
    expect(cont, "continuation output").toBeDefined();
    expect(cont!.output.address).toBe(contributor!.output.address);
    expect(decodeCadenceDatum(cont!.output.plutusData!)).toEqual(batchA.datums[1]);
    expect(lovelaceOf(cont!)).toBeGreaterThanOrEqual(remainder[0]!.total);
    expect(lovelaceOf(cont!)).toBeLessThan(50n * ADA);
    claimed = cont!;
  }, 120_000);

  it("5. S4: revokes pro-rata after the partial claim; Alice then claims the whole frozen continuation", async () => {
    const datum = batchA.datums[1]!;
    const inputQty = lovelaceOf(claimed);
    const { built, upperNow, frozenVesting, frozenDatum: frozen } = await adminCadence.revokeSchedule(claimed, {
      validUntil: (await chainTime(provider)) + 20 * SECOND,
    });
    // owed = input - unvested, recomputed independently.
    const unvested = datum.base.vesting[0]!.total -
      vestedQuantity(datum.base.vesting[0]!.total, datum.base.startTime, datum.base.endTime, upperNow);
    expect(frozenVesting).toEqual([ada(inputQty - unvested)]);
    expect(frozen).toEqual({
      ...datum,
      base: { ...datum.base, vesting: frozenVesting, endTime: upperNow },
      revoker: null,
    });
    const txHash = await submit("revoke after partial claim (key revoker)", built);
    const [frozenUtxo] = await schedulesOf(txHash, adminCadence);
    expect(frozenUtxo!.output.address).toBe(claimed.output.address);
    expect(decodeCadenceDatum(frozenUtxo!.output.plutusData!)).toEqual(frozen);
    expect(lovelaceOf(frozenUtxo!)).toBeGreaterThanOrEqual(inputQty - unvested);
    expect(frozen!.cliffTime).toBe(datum.cliffTime);

    // A frozen schedule cannot be revoked a second time.
    await expectOnChainFailure(
      "S11 second revoke of a frozen schedule (forced)",
      adminCadence.revokeSchedule(frozenUtxo!, { force: true }),
      "spend",
    );

    await waitForChain(frozen!.base.endTime);
    const before = (await alice.wallet.getUtxos()).reduce((s, u) => s + lovelaceOf(u), 0n);
    const full = await aliceCadence.claimSchedule(frozenUtxo!);
    expect(full.remainder).toEqual([]);
    const claimTx = await submit("full claim of frozen continuation", full.built);
    expect(await schedulesOf(claimTx, aliceCadence)).toHaveLength(0);
    await wait(2 * SECOND);
    const after = (await provider.fetchAddressUTxOs(alice.address)).reduce((s, u) => s + lovelaceOf(u), 0n);
    expect(after - before).toBeGreaterThan(inputQty - unvested - 2n * ADA); // minus the tx fee

    const lineage = await adminCadence.fetchBatchLineage(batchA.batchId);
    const contributor = lineage.schedules[1]!;
    expect(contributor.certified).toBe(true);
    expect(contributor.status).toBe("claimed");
    expect(contributor.txHistory.map((h) => h.action)).toEqual(["create", "claim", "revoke", "claim"]);
  }, 240_000);

  it("6. S11: rejects revoking an irrevocable schedule", async () => {
    const [investor] = batchA.schedules;
    await expect(adminCadence.revokeSchedule(investor!)).rejects.toThrow(/irrevocable/);
    await expectOnChainFailure(
      "S11 revoke of an irrevocable schedule (forced)",
      adminCadence.revokeSchedule(investor!, { force: true }),
      "spend",
    );
  }, 60_000);

  it("7. S10 + S12: while paused, new batches are rejected but claims still succeed", async () => {
    await setPaused(true);
    const now = adminCadence.alignedTime(await chainTime(provider));
    const one = [schedule({ startTime: now, cliffTime: now + 10 * SECOND })];
    await expect(adminCadence.createCertifiedBatch(one)).rejects.toThrow(/paused/);
    await expectOnChainFailure(
      "S10 batch while paused (forced)",
      adminCadence.createCertifiedBatch(one, { force: true }),
      "mint",
    );

    const [, , token] = batchA.schedules;
    const { built, remainder } = await aliceCadence.claimSchedule(token!);
    expect(remainder).toHaveLength(1);
    const txHash = await submit("claim while paused (native token)", built);
    const [cont] = await schedulesOf(txHash, aliceCadence);
    expect(quantityOf(cont!, tokenUnit)).toBeGreaterThanOrEqual(remainder[0]!.total);
    expect(quantityOf(cont!, tokenUnit)).toBeLessThan(1000n);

    await setPaused(false);
  }, 240_000);

  let smartWallet: { deployment: SmartWalletDeployment; scripts: SmartWalletScripts };
  let walletConfig: WalletConfig;
  let configDeployment: SettingsDeployment;
  let governance: { script: NativeScript; credential: Credential };
  let batchB: { txHash: string; batchId: string; schedules: UTxO[]; datums: CadenceDatum[] };
  let batchBStart: number;

  it("8. launches a 2-of-3 WalletConfig and Smart Wallet governed by the M-of-N native script, registering quorum_auth; certifies batch B", async () => {
    walletConfig = { members: [admin.key.hash, memberB.key.hash, memberC.key.hash], threshold: 2 };
    const signers = [admin.key.hash, memberB.key.hash];

    // The governance native script's withdraw-0 needs its stake credential registered first.
    const registration = await registerGovernanceScript({ provider, wallet: admin.wallet, network, config: walletConfig, signers });
    expect(registration.alreadyRegistered).toBe(false);
    expect(registration.credential).toEqual(quorumGovernanceCredential(walletConfig));
    await submit("governance native script RegisterCredential (2-of-3)", registration.built!, [memberB.wallet]);
    governance = { script: registration.script, credential: registration.credential };

    const config = await launchWalletConfig({ provider, wallet: admin.wallet, network, config: walletConfig, signers });
    // No single key can propose, apply or close: the instance is bound to the M-of-N credential.
    expect(config.deployment.auth).toEqual(governance.credential);
    expect(config.deployment.authKeyHash).toBeUndefined();
    expect(config.governanceCredential).toEqual(governance.credential);
    await submit("smart wallet config (2-of-3, M-of-N governed)", config.built, [memberB.wallet]);
    configDeployment = config.deployment;

    const launched = await launchSmartWallet({
      provider,
      wallet: admin.wallet,
      network,
      config: config.deployment,
      governance: { config: walletConfig, signers },
    });
    expect(launched.deployment.admin).toEqual(governance.credential);
    await submit(
      "smart wallet mint (M-of-N admin) + fee_cap and quorum_auth RegisterCredential",
      launched.built,
      [memberB.wallet],
    );
    smartWallet = { deployment: launched.deployment, scripts: launched.scripts };
    // Yaci Store's `accounts/` omits `active` even once registered: the launch
    // cannot tell, so by default it registers quorum_auth (a retry passes false).
    expect(await isStakeScriptRegistered(provider, smartWallet.scripts.quorumAuthHash, 0)).toBeUndefined();
    expect(smartWallet.scripts.credential).toEqual({ kind: "script", hash: smartWallet.scripts.quorumAuthHash });
    expect(smartWallet.scripts.credential.hash).not.toBe(smartWallet.scripts.feeCapHash);

    const now = adminCadence.alignedTime(await chainTime(provider));
    batchBStart = now;
    const created = await adminCadence.createCertifiedBatch([
      // [0] revocable by the 2-of-3 quorum through quorum_auth.
      schedule({
        startTime: now,
        cliffTime: now + 10 * SECOND,
        endTime: now + 200 * SECOND,
        revoker: smartWallet.scripts.credential,
        vesting: [ada(100n * ADA)],
      }),
      // [1] cancelled after its recovery_time in step 10.
      schedule({
        startTime: now,
        cliffTime: now + 5 * SECOND,
        endTime: now + 20 * SECOND,
        recoveryTime: now + 40 * SECOND,
        revoker: null,
        vesting: [ada(5n * ADA)],
      }),
      // [2] revocable by the admin's key: the S6 target.
      schedule({ startTime: now, cliffTime: now + 10 * SECOND, endTime: now + 200 * SECOND, vesting: [ada(50n * ADA)] }),
      // [3] the old design: the Smart Wallet's fee_cap spender as the revoker.
      schedule({
        startTime: now,
        cliffTime: now + 10 * SECOND,
        endTime: now + 200 * SECOND,
        revoker: { kind: "script", hash: smartWallet.scripts.feeCapHash },
        vesting: [ada(10n * ADA)],
      }),
    ]);
    const txHash = await submit("create batch B (quorum_auth + cancel + S6 + legacy fee_cap revokers)", created.built);
    const schedules = await schedulesOf(txHash, adminCadence);
    batchB = {
      txHash,
      batchId: created.batchId,
      schedules,
      datums: schedules.map((u) => decodeCadenceDatum(u.output.plutusData!)),
    };
    expect(batchB.datums[0]!.revoker).toEqual(smartWallet.scripts.credential);
  }, 240_000);

  /**
   * A WalletConfig proposal (to `newConfig`) authorized only by the parts
   * given: none, a 1-of-3 forced native withdraw-0, or a real 2-of-3.
   */
  async function walletConfigPropose(newConfig: WalletConfig, extraParts: PartEntry[]) {
    const settingsUtxo = await findSettingsUtxo(provider, smartWallet.scripts.configRef);
    expect(settingsUtxo, "WalletConfig settings UTxO").toBeDefined();
    const parts = proposeParts({
      script: smartWallet.scripts.configScript,
      settingsUtxo: settingsUtxo!,
      datum: { current: walletConfigToData(walletConfig), next: null, nextApply: null },
      newValue: walletConfigToData(newConfig),
      validFrom: await chainTime(provider),
      proposeAuth: governance.credential,
      authorizer: { manual: true },
      applyDelay: configDeployment.applyDelay,
      ttlMs: 20 * SECOND,
    });
    return new TxBuilder({ network, provider }).build([parts, extraParts], { payer: admin.wallet });
  }

  it("8b. HIGH #1: one key can neither lower the WalletConfig threshold nor close it; 2-of-3 can propose", async () => {
    const oneOfThree = { ...walletConfig, threshold: 1 };

    // Negative 1: the admin alone proposes threshold 1 with no governance withdraw-0.
    await expectOnChainFailure("High#1 single-key WalletConfig propose (threshold -> 1)", walletConfigPropose(oneOfThree, []), "spend");

    // Negative 2: the admin alone closes the WalletConfig (burns its NFT) with no governance withdraw-0.
    const settingsUtxo = await findSettingsUtxo(provider, smartWallet.scripts.configRef);
    await expectOnChainFailure(
      "High#1 single-key WalletConfig close",
      new TxBuilder({ network, provider }).build(
        closeParts({
          script: smartWallet.scripts.configScript,
          settingsUtxo: settingsUtxo!,
          applyAuth: governance.credential,
          authorizer: { manual: true },
        }),
        { payer: admin.wallet },
      ),
      "spend",
    );

    // Negative 3: the governance withdraw-0 forced with 1-of-3 signatures. The
    // Plutus settings check passes (the withdrawal is there), so only the
    // ledger's native-script check can stop it: the node must refuse it.
    const forced = governanceAuthorizerParts(walletConfig, [admin.key.hash], { force: true });
    const single = await walletConfigPropose(oneOfThree, forced.extraParts);
    await single.sign();
    // Every key the builder knows of has signed (the native script's other
    // members are never listed): the ledger alone must refuse it. Submitted
    // raw, since Mesh's submit hides the ledger's reason.
    expect(single.signedTx, "fully signed by the one key").toBeDefined();
    const refusal = await nodeSubmit(single.signedTx!);
    expect(refusal.ok, `High#1: the node accepted a 1-of-3 governance withdraw-0: ${refusal.raw}`).toBe(false);
    expect(refusal.raw).toMatch(/ScriptWitnessNotValidating/);
    expect(refusal.raw).not.toMatch(/ValueNotConserved|FeeTooSmall|BadInputs|OutsideValidityInterval/);
    const line = `High#1 1-of-3 governance withdraw-0 (forced, signed by one key): refused by the node (ScriptWitnessNotValidatingUTXOW)`;
    txLog.push(line);
    console.log(`  ✗ ${line}`);

    // Positive control: 2-of-3 lowering the threshold evaluates (not submitted)...
    const two = governanceAuthorizerParts(walletConfig, [admin.key.hash, memberB.key.hash]);
    await expectNodeAccepts(await walletConfigPropose(oneOfThree, two.extraParts));
    // ...and a 2-of-3 proposal lands on chain. Settings forbids proposing the
    // current value, so it proposes 3-of-3; it stays pending (never applied),
    // and quorum_auth reads only `current`, so later steps keep 2-of-3.
    await submit(
      "2-of-3 governed WalletConfig propose (threshold -> 3, left pending)",
      await walletConfigPropose({ ...walletConfig, threshold: 3 }, two.extraParts),
      [memberB.wallet],
    );
  }, 180_000);

  /** A Smart Wallet `Deposit` of 1 ADA: spends the wallet with no member signature. */
  async function depositParts() {
    const walletUtxo = await findWalletUtxo(provider, smartWallet.scripts);
    expect(walletUtxo, "Smart Wallet UTxO").toBeDefined();
    return walletDepositParts({
      script: smartWallet.scripts.walletScript,
      walletUtxo: walletUtxo!,
      datum: { spenders: [{ scriptHash: smartWallet.scripts.feeCapHash, data: 0 }], depositors: [] },
      deposit: [{ unit: "lovelace", quantity: String(ADA) }],
    });
  }

  const quorum = (signers: Party[]) =>
    quorumAuthorizerParts({
      fetcher: provider,
      configRef: smartWallet.scripts.configRef,
      quorumScript: smartWallet.scripts.quorumAuthScript,
      signers: signers.map((p) => p.key.hash),
    });

  it("S6: a revoke whose frozen continuation hijacks recovery_time is rejected on-chain", async () => {
    await waitForChain(batchBStart + 10 * SECOND);
    const target = batchB.schedules[2]!;
    // Control: the same raw revoke with the exact frozen datum evaluates.
    await expectNodeAccepts(await rawRevoke(target, (frozen) => frozen));
    await expectOnChainFailure(
      "S6 frozen recovery_time hijack",
      rawRevoke(target, (frozen) => ({ ...frozen, base: { ...frozen.base, recoveryTime: frozen.base.endTime + 1 } })),
      "spend",
    );
    await expectOnChainFailure(
      "S6 frozen locker hijack",
      rawRevoke(target, (frozen) => ({ ...frozen, base: { ...frozen.base, locker: memberC.key } })),
      "spend",
    );
  }, 120_000);

  it("S13 (regression): a 0-signature Smart Wallet Deposit satisfies the old fee_cap credential", async () => {
    // Why quorum_auth exists: with Script(feeCapHash) as the revoker, a wallet
    // Deposit, which needs no member signature, lets anyone revoke.
    const legacy = batchB.schedules[3]!;
    const built = await adminCadence.revokeSchedule(legacy, {
      validUntil: (await chainTime(provider)) + 20 * SECOND,
      authorizer: { manual: true },
      extraParts: [await depositParts(), invokeWithdrawalScript(smartWallet.scripts.feeCapScript)],
    });
    await expectNodeAccepts(built.built);
    const signers = built.built.signers.keyHashes;
    expect(signers).not.toContain(memberB.key.hash);
    expect(signers).not.toContain(memberC.key.hash);
    console.log("  ! legacy fee_cap revoker: a 0-signature Deposit builds and evaluates (not submitted)");
  }, 120_000);

  it("9. CRITICAL: quorum_auth rejects a 0-signature Deposit and 1-of-3; partial claim, then 2-of-3 revoke refunds the unvested part", async () => {
    const target = batchB.schedules[0]!;
    const validUntil = (await chainTime(provider)) + 30 * SECOND;

    // No quorum_auth withdrawal at all: the vesting script finds no authorization.
    await expectOnChainFailure(
      "S13 revoke without the quorum_auth withdrawal",
      adminCadence.revokeSchedule(target, { validUntil, authorizer: { manual: true } }),
      "spend",
    );
    // A Smart Wallet Deposit (0 member signatures) next to the quorum_auth withdraw-0.
    const none = await quorum([]);
    await expectOnChainFailure(
      "S13 Smart Wallet Deposit (0-of-3) authorizing quorum_auth",
      adminCadence.revokeSchedule(target, {
        validUntil,
        authorizer: none.authorizer,
        extraParts: [...none.extraParts, await depositParts()],
      }),
      "withdrawal",
    );
    // 1-of-3.
    const one = await quorum([admin]);
    await expectOnChainFailure(
      "S13 1-of-3 quorum_auth revoke",
      adminCadence.revokeSchedule(target, { validUntil, authorizer: one.authorizer, extraParts: one.extraParts }),
      "withdrawal",
    );

    // Alice claims part of it first.
    const claim = await aliceCadence.claimSchedule(target);
    const claimTx = await submit("partial claim (quorum_auth-revocable schedule)", claim.built);
    const [cont] = await schedulesOf(claimTx, aliceCadence);
    expect(decodeCadenceDatum(cont!.output.plutusData!)).toEqual(batchB.datums[0]);
    const inputQty = lovelaceOf(cont!);

    // 2-of-3: admin (payer, member A) and member B sign; the unvested part goes to an explicit refund address.
    const refundee = await party([]);
    const two = await quorum([admin, memberB]);
    const revoke = await adminCadence.revokeSchedule(cont!, {
      validUntil: (await chainTime(provider)) + 30 * SECOND,
      authorizer: two.authorizer,
      extraParts: two.extraParts,
      refundAddress: refundee.address,
    });
    await expectNodeAccepts(revoke.built);
    const datum = batchB.datums[0]!;
    const total = datum.base.vesting[0]!.total;
    const unvested = total - vestedQuantity(total, datum.base.startTime, datum.base.endTime, revoke.upperNow);
    const owed = inputQty - unvested;
    expect(revoke.frozenVesting).toEqual([ada(owed)]);
    expect(revoke.refund).toEqual({ lovelace: unvested });
    const revokeTx = await submit("2-of-3 quorum_auth revoke with refundAddress", revoke.built, [memberB.wallet]);

    const [frozen] = await schedulesOf(revokeTx, adminCadence);
    expect(frozen!.output.address).toBe(cont!.output.address);
    expect(decodeCadenceDatum(frozen!.output.plutusData!)).toEqual(revoke.frozenDatum);
    expect(revoke.frozenDatum!.revoker).toBeNull();
    expect(lovelaceOf(frozen!)).toBe(owed);
    const refunded = (await outputsOf(revokeTx)).filter((u) => u.output.address === refundee.address);
    expect(refunded.reduce((s, u) => s + lovelaceOf(u), 0n)).toBe(unvested);
    console.log(`  input ${inputQty}, owed (frozen) ${owed}, unvested (refunded) ${unvested} lovelace`);

    const lineage = await adminCadence.fetchBatchLineage(batchB.batchId);
    expect(lineage.certified).toBe(true);
    expect(lineage.schedules[0]).toMatchObject({ certified: true, status: "frozen" });
    expect(lineage.schedules[0]!.liveUtxo).toMatchObject({ txHash: revokeTx });
    expect(lineage.schedules[0]!.txHistory.map((h) => h.action)).toEqual(["create", "claim", "revoke"]);
  }, 300_000);

  it("10. the locker cancels after recovery_time and recovers the funds", async () => {
    const target = batchB.schedules[1]!;
    const datum = batchB.datums[1]!;
    await waitForChain(datum.base.recoveryTime + SECOND);
    const { built } = await adminCadence.cancelSchedule(target);
    const txHash = await submit("cancel after recovery_time", built);
    expect(await schedulesOf(txHash, adminCadence)).toHaveLength(0);
    const back = (await outputsOf(txHash)).filter((u) => u.output.address === admin.address);
    expect(back.reduce((s, u) => s + lovelaceOf(u), 0n)).toBeGreaterThan(4n * ADA);
    // After recovery_time a full Claim would pass too: certification rests on
    // the Cancel redeemer Yaci Store serves as `redeemer_data_hash`.
    const lineage = await adminCadence.fetchBatchLineage(batchB.batchId);
    expect(lineage.certified).toBe(true);
    expect(lineage.schedules[1]).toMatchObject({ certified: true, status: "cancelled", liveUtxo: null });
    expect(lineage.schedules[1]!.txHistory.at(-1)).toEqual({ txHash, action: "cancel" });
  }, 180_000);

  it("11. certifies 20 schedules in one transaction (benchmark)", async () => {
    const now = adminCadence.alignedTime(await chainTime(provider));
    const twenty = Array.from({ length: 20 }, (_, i) =>
      schedule({ startTime: now, cliffTime: now + (i + 1) * SECOND, vesting: [ada(BigInt(2 + i) * ADA)] }),
    );
    const { built, batchId, feeLovelace } = await adminCadence.createCertifiedBatch(twenty);
    expect(feeLovelace).toBe(40n * ADA);
    const txHash = await submit("create batch C (20 schedules)", built);
    const line =
      `batch of 20: ${built.tx.length / 2} bytes, fee ${built.fee} lovelace, ` +
      `ex-units ${json(built.exUnits)}, redeemers ${json(built.redeemers.map((r) => ({ tag: r.tag, exUnits: r.exUnits })))}`;
    txLog.push(line);
    console.log(`  ${line}`);
    expect(await schedulesOf(txHash, adminCadence)).toHaveLength(20);
    const lineage = await adminCadence.fetchBatchLineage(batchId);
    expect(lineage.certified).toBe(true);
    expect(lineage.schedules).toHaveLength(20);
  }, 180_000);

  it("12. a fee below the min-UTxO is raised to it, and batch_cert accepts it", async () => {
    const { params } = await settings.read();
    await changeSettings("fee=1 lovelace", { ...params, feePerScheduleLovelace: 1n });
    const now = adminCadence.alignedTime(await chainTime(provider));
    const created = await adminCadence.createCertifiedBatch([schedule({ startTime: now })]);
    expect(created.requiredFeeLovelace).toBe(1n);
    expect(created.paidFeeLovelace).toBeGreaterThan(1n);
    const txHash = await submit("create batch D (1-lovelace fee raised to min-UTxO)", created.built);
    const paid = (await outputsOf(txHash))
      .filter((u) => u.output.address === treasury)
      .reduce((s, u) => s + lovelaceOf(u), 0n);
    expect(paid).toBe(created.paidFeeLovelace);
    console.log(`  required fee 1 lovelace, paid ${paid} lovelace (min-UTxO)`);
    console.log(`\nDevnet transactions and rejections:\n  ${txLog.join("\n  ")}`);
  }, 180_000);
});
