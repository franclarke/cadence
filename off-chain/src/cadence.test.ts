import {
  type Asset,
  BlockfrostProvider,
  mConStr0,
  mConStr1,
  mConStr2,
  OfflineFetcher,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  serializeData,
} from "@meshsdk/core";
import { type VestedAsset, vestingDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  type BatchReceiptDatum,
  batchReceiptDatumToData,
  blockfrostLineageSource,
  bundledBlueprint,
  CadenceContract,
  type CadenceDatum,
  cadenceCancelRedeemer,
  cadenceClaimRedeemer,
  cadenceDatumToData,
  cadenceRevokeRedeemer,
  cadenceScripts,
  certifyBatchRedeemer,
  chunkSchedules,
  computeBatchId,
  computeFrozenBundle,
  decodeBatchReceiptDatum,
  decodeCadenceDatum,
  fetchBatchLineage,
  frozenEndTime,
  getBundledValidators,
  getCadenceValidators,
  hasBundledBlueprint,
  isNotFoundError,
  LineageIncompleteError,
  type LineageSource,
  type LineageTx,
  type LineageUtxo,
  MIN_RECOVERY_WINDOW_MS,
  type ScheduleInput,
  scheduleRisks,
  validateScheduleInput,
} from "./cadence.js";
import type { SettingsRef } from "./settings.js";

const KEY_A = "a1".repeat(28);
const KEY_B = "b2".repeat(28);
const SCRIPT_W = "c3".repeat(28);
const POLICY = "d4".repeat(28);
const TOKEN = "55534d"; // "USM"
const ZERO_TX = "00".repeat(32);

const ada = (total: bigint): VestedAsset => ({ policyId: "", assetName: "", total });
const usdm = (total: bigint): VestedAsset => ({ policyId: POLICY, assetName: TOKEN, total });

// The Aiken reference timeline (on-chain/lib/cadence_test_helpers.ak).
const START = 1000;
const CLIFF = 1500;
const END = 2000;
const RECOVERY = 3000;

const datum = (overrides: Partial<CadenceDatum> = {}): CadenceDatum => ({
  base: {
    beneficiary: { kind: "key", hash: KEY_A },
    locker: { kind: "key", hash: KEY_B },
    vesting: [ada(1000n), usdm(2000n)],
    startTime: START,
    endTime: END,
    recoveryTime: RECOVERY,
  },
  cliffTime: CLIFF,
  revoker: { kind: "script", hash: SCRIPT_W },
  batchId: "ab".repeat(32),
  ...overrides,
});

const cbor = (d: CadenceDatum) => serializeData(cadenceDatumToData(d), "Mesh");

const assets = (lovelace: bigint, token = 0n): Asset[] => [
  { unit: "lovelace", quantity: lovelace.toString() },
  ...(token > 0n ? [{ unit: POLICY + TOKEN, quantity: token.toString() }] : []),
];

describe("blueprint", () => {
  it("bundles exactly the three Cadence validators", () => {
    expect(hasBundledBlueprint()).toBe(true);
    const titles = bundledBlueprint!.validators.map((v) => v.title);
    expect(titles.every((t) => /^(cadence_vesting|batch_cert|quorum_auth)\./.test(t))).toBe(true);
    expect(titles).toEqual(expect.arrayContaining(["quorum_auth.quorum_auth.withdraw", "quorum_auth.quorum_auth.publish"]));
    const validators = getBundledValidators();
    expect(validators.vesting).toMatch(/^[0-9a-f]+$/);
    expect(validators.batchCert).toMatch(/^[0-9a-f]+$/);
    expect(validators.quorumAuth).toMatch(/^[0-9a-f]+$/);
  });

  it("keeps the audited cadence_vesting and batch_cert hashes", () => {
    const hashOf = (suffix: string) => bundledBlueprint!.validators.find((v) => v.title.endsWith(suffix))!.hash;
    expect(hashOf("cadence_vesting.spend")).toBe("bef1f7b88116ce9ef3bccd1b409bc1d72fefd2104a36b4c44de3a9e4");
    expect(hashOf("batch_cert.mint")).toBe("647339cda8f4c4ca2d303d8359f383a614ef1f4417441c28131e7870");
    expect(hashOf("quorum_auth.withdraw")).toBe(hashOf("quorum_auth.publish"));
  });

  it("names the missing validator", () => {
    expect(() => getCadenceValidators({ validators: [] })).toThrow(/cadence_vesting\.spend/);
  });

  it("derives the vesting hash the blueprint states, and a settings-bound cert policy", () => {
    const settings: SettingsRef = { policyId: "ee".repeat(28), tokenName: "73657474696e6773", address: "" };
    const scripts = cadenceScripts(getBundledValidators(), settings, 0);
    const blueprintHash = bundledBlueprint!.validators.find((v) =>
      v.title.endsWith("cadence_vesting.spend"),
    )!.hash;
    expect(scripts.vestingHash).toBe(blueprintHash);
    expect(scripts.vestingAddress.startsWith("addr_test1w")).toBe(true);
    expect(scripts.certPolicyId).toMatch(/^[0-9a-f]{56}$/);
    const other = cadenceScripts(getBundledValidators(), { ...settings, policyId: "ef".repeat(28) }, 0);
    expect(other.certPolicyId).not.toBe(scripts.certPolicyId);
    expect(other.vestingHash).toBe(scripts.vestingHash);
  });
});

describe("batch_id", () => {
  it("matches the Aiken golden vector", () => {
    expect(computeBatchId({ txHash: ZERO_TX, outputIndex: 7 })).toBe(
      "6dd954d6d5c7174b748b0e6e7c8c7266825b47cc7fc4a9253a492cc0c8c682cc",
    );
  });

  it("is unique per seed output", () => {
    expect(computeBatchId({ txHash: ZERO_TX, outputIndex: 0 })).not.toBe(
      computeBatchId({ txHash: ZERO_TX, outputIndex: 7 }),
    );
  });
});

describe("Plutus data codecs", () => {
  it("lays CadenceDatum out as Constr 0 [VestingDatum, Int, Option<Credential>, ByteArray]", () => {
    const d = datum();
    const expected = mConStr0([
      vestingDatumToData(d.base),
      CLIFF,
      mConStr0([mConStr1([SCRIPT_W])]),
      d.batchId,
    ]);
    expect(cbor(d)).toBe(serializeData(expected, "Mesh"));
  });

  it.each([
    ["revocable by a script, multi-asset", datum()],
    ["irrevocable", datum({ revoker: null })],
    ["revocable by a key", datum({ revoker: { kind: "key", hash: KEY_B } })],
    [
      "script beneficiary and locker, uncertified",
      datum({
        base: { ...datum().base, beneficiary: { kind: "script", hash: SCRIPT_W }, locker: { kind: "script", hash: SCRIPT_W } },
        batchId: "",
      }),
    ],
    ["ADA only", datum({ base: { ...datum().base, vesting: [ada(5_000_000n)] } })],
  ])("round-trips CadenceDatum: %s", (_, d) => {
    expect(decodeCadenceDatum(cbor(d))).toEqual(d);
  });

  it("round-trips BatchReceiptDatum for key and script creators", () => {
    for (const creator of [
      { kind: "key", hash: KEY_A },
      { kind: "script", hash: SCRIPT_W },
    ] as const) {
      const receipt: BatchReceiptDatum = { batchId: "cd".repeat(32), scheduleCount: 10, creator };
      const encoded = serializeData(batchReceiptDatumToData(receipt), "Mesh");
      expect(encoded).toBe(
        serializeData(
          mConStr0([receipt.batchId, 10, creator.kind === "key" ? mConStr0([creator.hash]) : mConStr1([creator.hash])]),
          "Mesh",
        ),
      );
      expect(decodeBatchReceiptDatum(encoded)).toEqual(receipt);
    }
  });

  it("rejects data that is not a CadenceDatum", () => {
    expect(() => decodeCadenceDatum(serializeData(mConStr0([1n]), "Mesh"))).toThrow(/CadenceDatum/);
    const receipt = serializeData(batchReceiptDatumToData({ batchId: "", scheduleCount: 1, creator: { kind: "key", hash: KEY_A } }), "Mesh");
    expect(() => decodeCadenceDatum(receipt)).toThrow(/CadenceDatum/);
    expect(() => decodeBatchReceiptDatum(cbor(datum()))).toThrow(/BatchReceiptDatum/);
  });

  it("encodes the redeemers in declaration order", () => {
    expect(cadenceClaimRedeemer()).toEqual(mConStr0([]));
    expect(cadenceCancelRedeemer()).toEqual(mConStr1([]));
    expect(cadenceRevokeRedeemer()).toEqual(mConStr2([]));
    expect(serializeData(certifyBatchRedeemer({ txHash: ZERO_TX, outputIndex: 7 }), "Mesh")).toBe(
      serializeData(mConStr0([mConStr0([ZERO_TX, 7])]), "Mesh"),
    );
  });
});

describe("Revoke math (parity with cadence_types.test.ak)", () => {
  const bundle = [ada(1000n), usdm(500n)];

  it("owes nothing before the cliff when exactly funded", () => {
    expect(computeFrozenBundle(bundle, assets(1000n, 500n), START, CLIFF, END, CLIFF - 1)).toEqual([]);
  });

  it("owes the vested share at the cliff, multi-asset", () => {
    expect(
      computeFrozenBundle([ada(1000n), usdm(2000n)], assets(1000n, 2000n), START, CLIFF, END, CLIFF),
    ).toEqual([ada(500n), usdm(1000n)]);
  });

  it("owes input minus unvested after a partial claim", () => {
    expect(computeFrozenBundle([ada(1000n)], assets(500n), START, CLIFF, END, 1800)).toEqual([ada(300n)]);
  });

  it("drops a fully claimed asset", () => {
    expect(
      computeFrozenBundle([ada(1000n), usdm(2000n)], assets(300n, 2000n), START, CLIFF, END, 1700),
    ).toEqual([usdm(1400n)]);
  });

  it("never owes a negative amount when underfunded", () => {
    expect(computeFrozenBundle([ada(1000n)], assets(100n), START, CLIFF, END, 1600)).toEqual([]);
  });

  it("floors the vested amount like linear.vested_quantity", () => {
    // vested(7, 1000..2000, 1999) = floor(7 * 999 / 1000) = 6 → unvested 1 → owed 6.
    expect(computeFrozenBundle([ada(7n)], assets(7n), START, CLIFF, END, 1999)).toEqual([ada(6n)]);
  });

  it("keeps the frozen end strictly after the cliff", () => {
    expect(frozenEndTime(CLIFF, 1700)).toBe(1700);
    expect(frozenEndTime(CLIFF, CLIFF)).toBe(CLIFF + 1);
    expect(frozenEndTime(CLIFF, CLIFF - 50)).toBe(CLIFF + 1);
  });
});

describe("validateScheduleInput", () => {
  const VESTING = "f0".repeat(28);
  const CERT = "f1".repeat(28);
  const ok: ScheduleInput = {
    beneficiary: { kind: "key", hash: KEY_A },
    locker: { kind: "key", hash: KEY_B },
    revoker: { kind: "script", hash: SCRIPT_W },
    vesting: [ada(10n), usdm(5n)],
    startTime: START,
    cliffTime: CLIFF,
    endTime: END,
    recoveryTime: RECOVERY,
  };

  it("accepts a well-formed schedule, with or without a cliff at start", () => {
    expect(() => validateScheduleInput(ok, VESTING, CERT)).not.toThrow();
    expect(() => validateScheduleInput({ ...ok, cliffTime: START, revoker: null }, VESTING, CERT)).not.toThrow();
  });

  it.each<[string, Partial<ScheduleInput>, RegExp]>([
    ["cliff before start", { cliffTime: START - 1 }, /start_time <= cliff_time/],
    ["cliff at end", { cliffTime: END }, /cliff_time < end_time/],
    ["recovery at end", { recoveryTime: END }, /end_time < recovery_time/],
    ["empty bundle", { vesting: [] }, /at least one asset/],
    ["zero total", { vesting: [ada(0n)] }, /positive/],
    ["unsorted bundle", { vesting: [usdm(5n), ada(10n)] }, /ascending/],
    ["duplicate asset", { vesting: [ada(1n), ada(2n)] }, /ascending/],
    ["short key hash", { beneficiary: { kind: "key", hash: "01" } }, /beneficiary.*28-byte/],
    ["non-hex hash", { locker: { kind: "key", hash: "zz".repeat(28) } }, /locker.*28-byte/],
    ["vesting script as locker", { locker: { kind: "script", hash: VESTING } }, /locker.*cadence_vesting/],
    ["cert policy as revoker", { revoker: { kind: "script", hash: CERT } }, /revoker.*batch_cert/],
    ["fractional time", { startTime: 1000.5 }, /integer/],
  ])("rejects %s", (_, patch, message) => {
    expect(() => validateScheduleInput({ ...ok, ...patch }, VESTING, CERT)).toThrow(message);
  });
});

describe("scheduleRisks", () => {
  const DAY = 86_400_000;
  const terms = (recoveryGap: number, vesting = [ada(10n)]) => ({
    vesting,
    endTime: END,
    recoveryTime: END + recoveryGap,
  });
  const plain = scriptAddress("e5".repeat(28));
  const staked = scriptAddress("e5".repeat(28), KEY_B);
  const addressOf = (a: ReturnType<typeof scriptAddress>) => serializeAddressObj(a, 0);
  const codes = (r: ReturnType<typeof scheduleRisks>) => r.map((x) => x.code);

  it("has nothing to report for a long window, one asset and no stake credential", () => {
    expect(scheduleRisks(terms(MIN_RECOVERY_WINDOW_MS), addressOf(plain))).toEqual([]);
  });

  it("flags a recovery window shorter than 30 days, down to the 1 ms batch_cert accepts", () => {
    expect(MIN_RECOVERY_WINDOW_MS).toBe(30 * DAY);
    expect(codes(scheduleRisks(terms(MIN_RECOVERY_WINDOW_MS - 1)))).toEqual(["short-recovery-window"]);
    const [risk] = scheduleRisks(terms(1));
    expect(risk!.message).toMatch(/1 second|less than a minute/);
  });

  it("flags bundles above the tested size", () => {
    const three = [ada(1n), usdm(1n), { policyId: POLICY, assetName: "00", total: 1n }];
    expect(codes(scheduleRisks(terms(60 * DAY, [ada(1n), usdm(1n)])))).toEqual([]);
    expect(codes(scheduleRisks(terms(60 * DAY, three)))).toEqual(["large-bundle"]);
  });

  it("flags a lock address that carries a stake credential", () => {
    const risks = scheduleRisks(terms(60 * DAY), addressOf(staked));
    expect(codes(risks)).toEqual(["staked-lock"]);
    expect(risks[0]!.message).toContain(KEY_B.slice(0, 8));
  });
});

describe("chunkSchedules", () => {
  const n = (count: number) => Array.from({ length: count }, (_, i) => i);

  it.each([
    [0, []],
    [1, [1]],
    [20, [20]],
    [45, [20, 20, 5]],
  ])("splits %i schedules into batches of %j", (count, sizes) => {
    const batches = chunkSchedules(n(count));
    expect(batches.map((b) => b.length)).toEqual(sizes);
    expect(batches.flat()).toEqual(n(count));
  });

  it("honours a custom batch size and rejects a non-positive one", () => {
    expect(chunkSchedules(n(5), 2)).toEqual([[0, 1], [2, 3], [4]]);
    expect(() => chunkSchedules(n(5), 0)).toThrow(/positive/);
    expect(() => chunkSchedules(n(5), 1.5)).toThrow(/positive/);
  });
});

// ------------------------------------------------------------------ lineage

const VESTING_HASH = "f0".repeat(28);
const CERT_POLICY = "f1".repeat(28);
const VESTING_ADDR = serializeAddressObj(
  { constructor: 0, fields: [{ constructor: 1, fields: [{ bytes: VESTING_HASH }] }, { constructor: 1, fields: [] }] } as never,
  0,
);
const VESTING_ADDR_OTHER_STAKE = serializeAddressObj(scriptAddress(VESTING_HASH, KEY_B), 0);
const WALLET_ADDR = serializeAddressObj(pubKeyAddress(KEY_A), 0);
const BATCH_SEED = { txHash: "99".repeat(32), outputIndex: 0 };
const BATCH_ID = computeBatchId(BATCH_SEED);
const NFT = CERT_POLICY + BATCH_ID;

type Out = { address: string; amount?: Asset[]; datum?: string };
type Spend = { redeemer?: "claim" | "cancel" | "revoke" };

/** An in-memory chain: txs by hash, and which tx consumed which output. */
class FakeChain implements LineageSource {
  readonly txs = new Map<string, LineageTx>();
  readonly spentBy = new Map<string, string>();
  private n = 0;

  tx(
    inputs: (LineageUtxo & Spend)[],
    outputs: Out[],
    validity: { validFrom?: number; validUntil?: number } = {},
  ): LineageUtxo[] {
    const txHash = (++this.n).toString(16).padStart(64, "0");
    const outs: LineageUtxo[] = outputs.map((o, outputIndex) => ({
      txHash,
      outputIndex,
      address: o.address,
      amount: o.amount ?? assets(2_000_000n),
      datum: o.datum ?? null,
    }));
    const redeemers: LineageTx["redeemers"] = {};
    for (const i of inputs) {
      this.spentBy.set(`${i.txHash}#${i.outputIndex}`, txHash);
      if (i.redeemer) redeemers[`${i.txHash}#${i.outputIndex}`] = i.redeemer;
    }
    this.txs.set(txHash, {
      txHash,
      inputs: inputs.map(({ redeemer: _, ...u }) => u),
      outputs: outs,
      redeemers,
      ...validity,
    });
    return outs;
  }

  mintTx: string | null = null;
  async findMintTx(unit: string) {
    return unit === NFT ? this.mintTx : null;
  }
  async fetchTx(txHash: string) {
    const tx = this.txs.get(txHash);
    if (!tx) throw new Error(`unknown tx ${txHash}`);
    return tx;
  }
  async findConsumingTx(utxo: { txHash: string; outputIndex: number }) {
    return this.spentBy.get(`${utxo.txHash}#${utxo.outputIndex}`) ?? null;
  }
}

const receiptCbor = (scheduleCount: number, batchId = BATCH_ID) =>
  serializeData(
    batchReceiptDatumToData({ batchId, scheduleCount, creator: { kind: "key", hash: KEY_A } }),
    "Mesh",
  );

/** A certified batch of the given schedule datums, minted from BATCH_SEED. */
function mintBatch(chain: FakeChain, datums: CadenceDatum[], receipt = receiptCbor(datums.length)) {
  const seed: LineageUtxo = { ...BATCH_SEED, address: WALLET_ADDR, amount: assets(100_000_000n), datum: null };
  const outs = chain.tx(
    [seed],
    [
      ...datums.map((d) => ({ address: VESTING_ADDR, datum: cbor(d) })),
      { address: WALLET_ADDR, amount: [...assets(2_000_000n), { unit: NFT, quantity: "1" }], datum: receipt },
    ],
  );
  chain.mintTx = outs[0]!.txHash;
  return outs;
}

const lineage = (chain: FakeChain) =>
  fetchBatchLineage(chain, BATCH_ID, { certPolicyId: CERT_POLICY, vestingHash: VESTING_HASH });

describe("fetchBatchLineage", () => {
  const d = datum({ batchId: BATCH_ID, base: { ...datum().base, vesting: [ada(1000n)] } });

  it("certifies untouched schedules as active", async () => {
    const chain = new FakeChain();
    const outs = mintBatch(chain, [d, datum({ batchId: BATCH_ID, revoker: null })]);
    const result = await lineage(chain);
    expect(result.certified).toBe(true);
    expect(result.mintTxHash).toBe(outs[0]!.txHash);
    expect(result.receipt).toMatchObject({ scheduleCount: 2, batchId: BATCH_ID });
    expect(result.schedules.map((s) => [s.certified, s.status])).toEqual([
      [true, "active"],
      [true, "active"],
    ]);
    expect(result.schedules[0]!.liveUtxo).toMatchObject({ txHash: outs[0]!.txHash, outputIndex: 0 });
    expect(result.schedules[0]!.txHistory).toEqual([{ txHash: outs[0]!.txHash, action: "create" }]);
  });

  it("follows a 1-to-1 partial claim, then a revoke into a frozen continuation", async () => {
    const chain = new FakeChain();
    const [s] = mintBatch(chain, [d]);
    const [cont] = chain.tx(
      [{ ...s!, redeemer: "claim" }],
      [{ address: VESTING_ADDR, datum: cbor(d), amount: assets(800n) }, { address: WALLET_ADDR }],
      { validFrom: 1600 },
    );
    const frozen: CadenceDatum = {
      ...d,
      base: { ...d.base, vesting: [ada(500n)], endTime: 1700 },
      revoker: null,
    };
    const [frozenOut] = chain.tx(
      [cont!],
      [{ address: VESTING_ADDR, datum: cbor(frozen), amount: assets(500n) }],
      { validUntil: 1700 },
    );
    const [schedule] = (await lineage(chain)).schedules;
    expect(schedule).toMatchObject({ certified: true, status: "frozen" });
    expect(schedule!.liveUtxo).toMatchObject({ txHash: frozenOut!.txHash, outputIndex: 0 });
    expect(schedule!.currentDatum).toEqual(frozen);
    expect(schedule!.txHistory.map((h) => h.action)).toEqual(["create", "claim", "revoke"]);
  });

  it("treats a full claim, a cancel and an empty revoke as terminal", async () => {
    const chain = new FakeChain();
    // The empty revoke's schedule holds exactly its unvested total before the cliff.
    const exact = { ...d, cliffTime: 1502, base: { ...d.base, vesting: [ada(2_000_000n)] } };
    const [a, b, c] = mintBatch(chain, [d, { ...d, cliffTime: 1501 }, exact]);
    chain.tx([{ ...a!, redeemer: "claim" }], [{ address: WALLET_ADDR }], { validFrom: END });
    chain.tx([{ ...b!, redeemer: "cancel" }], [{ address: WALLET_ADDR }], { validFrom: RECOVERY + 1 });
    chain.tx([c!], [{ address: WALLET_ADDR }], { validUntil: CLIFF - 10 }); // no redeemer: only a revoke fits
    const statuses = (await lineage(chain)).schedules.map((s) => [s.certified, s.status, s.liveUtxo]);
    expect(statuses).toEqual([
      [true, "claimed", null],
      [true, "cancelled", null],
      [true, "revoked", null],
    ]);
  });

  it("refuses to attribute an ambiguous multi-continuation claim (spec §8)", async () => {
    const chain = new FakeChain();
    const [s] = mintBatch(chain, [d]);
    // An uncertified twin with the same datum, locked directly at the script.
    const [twin] = chain.tx([], [{ address: VESTING_ADDR, datum: cbor(d) }]);
    chain.tx(
      [
        { ...s!, redeemer: "claim" },
        { ...twin!, redeemer: "claim" },
      ],
      [
        { address: VESTING_ADDR, datum: cbor(d) },
        { address: VESTING_ADDR, datum: cbor(d) },
      ],
      { validFrom: 1600 },
    );
    const [schedule] = (await lineage(chain)).schedules;
    expect(schedule!.certified).toBe(false);
    expect(schedule!.reason).toMatch(/ambiguous/i);
  });

  it("refuses a claim that splits one schedule into two continuations", async () => {
    const chain = new FakeChain();
    const [s] = mintBatch(chain, [d]);
    chain.tx(
      [{ ...s!, redeemer: "claim" }],
      [
        { address: VESTING_ADDR, datum: cbor(d) },
        { address: VESTING_ADDR, datum: cbor(d) },
      ],
      { validFrom: 1600 },
    );
    const [schedule] = (await lineage(chain)).schedules;
    expect(schedule!.certified).toBe(false);
    expect(schedule!.reason).toMatch(/ambiguous/i);
  });

  it("refuses a revoke continuation that is not the frozen form of the schedule", async () => {
    const chain = new FakeChain();
    const [s] = mintBatch(chain, [d]);
    const hijacked: CadenceDatum = {
      ...d,
      base: { ...d.base, recoveryTime: 1800, endTime: 1700 },
      revoker: null,
    };
    chain.tx([{ ...s!, redeemer: "revoke" }], [{ address: VESTING_ADDR, datum: cbor(hijacked) }], { validUntil: 1700 });
    const [schedule] = (await lineage(chain)).schedules;
    expect(schedule!.certified).toBe(false);
    expect(schedule!.reason).toMatch(/frozen/i);
  });

  it("ends at a claim valid from end_time, never certifying an output that copies the datum", async () => {
    for (const redeemer of ["claim", undefined] as const) {
      const chain = new FakeChain();
      const [s] = mintBatch(chain, [d]);
      const [fake] = chain.tx(
        [{ ...s!, redeemer }],
        [{ address: VESTING_ADDR, datum: cbor(d), amount: assets(1n) }, { address: WALLET_ADDR }],
        { validFrom: END },
      );
      const [schedule] = (await lineage(chain)).schedules;
      expect(schedule).toMatchObject({ certified: true, status: "claimed", liveUtxo: null });
      expect(schedule!.liveUtxo).not.toMatchObject({ txHash: fake!.txHash });
      expect(schedule!.txHistory.map((h) => h.action)).toEqual(["create", "claim"]);
    }
  });

  it("loses a partial claim whose continuation changes the stake credential", async () => {
    const chain = new FakeChain();
    const [s] = mintBatch(chain, [d]);
    chain.tx(
      [{ ...s!, redeemer: "claim" }],
      [{ address: VESTING_ADDR_OTHER_STAKE, datum: cbor(d), amount: assets(800n) }],
      { validFrom: 1600 },
    );
    const [schedule] = (await lineage(chain)).schedules;
    expect(schedule).toMatchObject({ certified: false, status: "unknown", liveUtxo: null });
  });

  it("loses a claim-like spend whose lower bound is unknown", async () => {
    const chain = new FakeChain();
    const [s] = mintBatch(chain, [d]);
    // No redeemer served and no validity: partial or terminal cannot be told.
    chain.tx([s!], [{ address: VESTING_ADDR, datum: cbor(d), amount: assets(800n) }]);
    const [schedule] = (await lineage(chain)).schedules;
    expect(schedule).toMatchObject({ certified: false, status: "unknown", liveUtxo: null });
    expect(schedule!.reason).toMatch(/action cannot be verified/);
    // With the redeemer served, the claim is known but its bound still is not.
    const served = new FakeChain();
    const [t] = mintBatch(served, [d]);
    served.tx([{ ...t!, redeemer: "claim" }], [{ address: VESTING_ADDR, datum: cbor(d), amount: assets(800n) }]);
    expect((await lineage(served)).schedules[0]!.reason).toMatch(/lower bound is missing/);
  });

  it("infers a partial claim only from a lower bound in [cliff, end) and a continuation", async () => {
    for (const [validFrom, certified] of [
      [1600, true],
      [CLIFF - 1, false], // before the cliff no claim passes: not inferred
    ] as const) {
      const chain = new FakeChain();
      const [s] = mintBatch(chain, [d]);
      chain.tx([s!], [{ address: VESTING_ADDR, datum: cbor(d), amount: assets(800n) }], { validFrom });
      const [schedule] = (await lineage(chain)).schedules;
      expect(schedule!.certified).toBe(certified);
      expect(schedule!.status).toBe(certified ? "active" : "unknown");
    }
  });

  // After recovery_time both a full Claim and a Cancel pass the validator,
  // whatever outputs copy the datum: only the redeemer tells them apart.
  describe("terminal spends after end_time (High #2)", () => {
    const frozenCopy: CadenceDatum = { ...d, base: { ...d.base, vesting: [ada(500n)], endTime: 1700 }, revoker: null };
    const decoys = {
      none: [{ address: WALLET_ADDR }],
      sameOut: [{ address: VESTING_ADDR, datum: cbor(d), amount: assets(1n) }, { address: WALLET_ADDR }],
      frozenOut: [{ address: VESTING_ADDR, datum: cbor(frozenCopy), amount: assets(1n) }],
    };

    it.each([["none"], ["sameOut"], ["frozenOut"]] as const)(
      "loses a spend valid after recovery_time with no redeemer (%s)",
      async (decoy) => {
        const chain = new FakeChain();
        const [s] = mintBatch(chain, [d]);
        chain.tx([s!], decoys[decoy], { validFrom: RECOVERY + 1 });
        const [schedule] = (await lineage(chain)).schedules;
        expect(schedule).toMatchObject({ certified: false, status: "unknown", liveUtxo: null });
        expect(schedule!.reason).toMatch(/redeemer required/);
      },
    );

    it.each([
      ["at end_time", END, "sameOut"],
      ["at recovery_time", RECOVERY, "frozenOut"],
      ["between", END + 1, "none"],
    ] as const)("infers a full claim %s (validFrom %i) with no redeemer and a %s decoy: Cancel cannot run yet", async (_, validFrom, decoy) => {
      const chain = new FakeChain();
      const [s] = mintBatch(chain, [d]);
      chain.tx([s!], decoys[decoy], { validFrom });
      const [schedule] = (await lineage(chain)).schedules;
      expect(schedule).toMatchObject({ certified: true, status: "claimed", liveUtxo: null });
      expect(schedule!.txHistory.map((h) => h.action)).toEqual(["create", "claim"]);
    });

    it.each([["cancel", "cancelled"], ["claim", "claimed"]] as const)(
      "follows an explicit %s after recovery_time, ignoring a datum-copying output",
      async (redeemer, status) => {
        const chain = new FakeChain();
        const [s] = mintBatch(chain, [d]);
        chain.tx([{ ...s!, redeemer }], decoys.sameOut, { validFrom: RECOVERY + 1 });
        const [schedule] = (await lineage(chain)).schedules;
        expect(schedule).toMatchObject({ certified: true, status, liveUtxo: null });
        expect(schedule!.txHistory.map((h) => h.action)).toEqual(["create", redeemer]);
      },
    );

    it("loses a cancel whose lower bound is not after recovery_time", async () => {
      const chain = new FakeChain();
      const [s] = mintBatch(chain, [d]);
      chain.tx([{ ...s!, redeemer: "cancel" }], decoys.none, { validFrom: RECOVERY });
      const [schedule] = (await lineage(chain)).schedules;
      expect(schedule).toMatchObject({ certified: false, status: "unknown" });
      expect(schedule!.reason).toMatch(/cancel validity lower bound must be after recovery_time/);
    });
  });

  it("does not guess the action of an unclassifiable spend", async () => {
    const chain = new FakeChain();
    const irrevocable = { ...d, revoker: null };
    const [s] = mintBatch(chain, [irrevocable]);
    // No redeemer, no continuation, bounds inside the schedule, no revoker: no rule fits.
    chain.tx([s!], [{ address: WALLET_ADDR }], { validFrom: 1600, validUntil: 1700 });
    const [schedule] = (await lineage(chain)).schedules;
    expect(schedule).toMatchObject({ certified: false, status: "unknown" });
    expect(schedule!.reason).toMatch(/action cannot be verified/);
  });

  it("replays the only action left (Revoke) and loses it when the validator could not have passed it", async () => {
    const chain = new FakeChain();
    const [s] = mintBatch(chain, [d]);
    // A lower bound past the cliff does not make this a claim: no continuation.
    chain.tx([s!], [{ address: WALLET_ADDR }], { validFrom: 1600, validUntil: 1700 });
    const [schedule] = (await lineage(chain)).schedules;
    expect(schedule).toMatchObject({ certified: false, status: "unknown" });
    expect(schedule!.reason).toMatch(/no frozen continuation/);
  });

  it("loses a revoke whose frozen amounts or end do not replay the validator", async () => {
    const chain = new FakeChain();
    const [s] = mintBatch(chain, [d]);
    // At 1700, 300 of the 1000 total is unvested: the 2 ADA input owes 1_999_700, not 5.
    const wrong: CadenceDatum = { ...d, base: { ...d.base, vesting: [ada(5n)], endTime: 1700 }, revoker: null };
    chain.tx([{ ...s!, redeemer: "revoke" }], [{ address: VESTING_ADDR, datum: cbor(wrong) }], { validUntil: 1700 });
    const [schedule] = (await lineage(chain)).schedules;
    expect(schedule).toMatchObject({ certified: false, status: "unknown" });
    expect(schedule!.reason).toMatch(/frozen/);
  });

  it("rejects a batch whose receipt does not match the mint", async () => {
    const chain = new FakeChain();
    mintBatch(chain, [d], receiptCbor(2));
    const result = await lineage(chain);
    expect(result.certified).toBe(false);
    expect(result.reason).toMatch(/schedule_count/);
    expect(result.schedules.every((s) => !s.certified)).toBe(true);
  });

  it("ignores schedule outputs bound to another batch", async () => {
    const chain = new FakeChain();
    mintBatch(chain, [d, datum({ batchId: "ee".repeat(32) })], receiptCbor(2));
    const result = await lineage(chain);
    expect(result.certified).toBe(false);
    expect(result.reason).toMatch(/batch_id/);
  });

  it("reports a batch that was never minted", async () => {
    const chain = new FakeChain();
    await expect(lineage(chain)).rejects.toThrow(/No BatchCert/);
  });
});

// blake2b-256 of each CadenceRedeemer's CBOR, as Yaci Store and Blockfrost
// serve it in `redeemer_data_hash` (Mesh writes the definite form `d87980`;
// the indefinite `d8799fff` is the same Data in another encoding).
const REDEEMER_HASH = {
  claim: "923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec",
  cancel: "8392f0c940435c06888f9bdb8c74a95dc69f156367d6a089cf008ae05caae01e",
  revoke: "ff5f5c41a5884f08c6e2055d2c44d4b2548b5fc30b47efaa7d337219190886c5",
} as const;
const REDEEMER_HASH_INDEFINITE = {
  claim: "1b44214718f87314c393e4f1cd32b06bc7df47cf60925fe1ea7393551c170c85",
  cancel: "e5ee0cfe4d99494b8022f26e0cefd24fc78b23f798d59886eba97f9f6475648f",
  revoke: "902ae6621250a1984857e2a2fd10c60d967334dd2543a0f0400f78cab3a807c2",
} as const;

describe("blockfrostLineageSource redeemers (Medium #1)", () => {
  const meshError = (status: number) => JSON.stringify({ data: { status_code: status }, headers: {}, status });
  const T = "ab".repeat(32);
  const IN = (n: number) => ({ tx_hash: `0${n}`.repeat(32), output_index: 0, address: "addr_x", amount: [] });
  const sourceWith = (redeemers: () => unknown) => {
    const seen: string[] = [];
    const responses: Record<string, unknown> = {
      [`txs/${T}/utxos`]: { inputs: [IN(3), IN(1), IN(2)], outputs: [] },
      [`txs/${T}`]: { hash: T, valid_contract: true },
    };
    const source = blockfrostLineageSource({
      get: async (path: string) => {
        seen.push(path);
        if (path === `txs/${T}/redeemers`) return redeemers();
        if (!(path in responses)) throw meshError(404);
        return responses[path];
      },
    } as unknown as Parameters<typeof blockfrostLineageSource>[0]);
    return { source, seen };
  };
  const ref = (n: number) => `${`0${n}`.repeat(32)}#0`;

  it("resolves Claim, Cancel and Revoke from redeemer_data_hash alone, in either encoding", async () => {
    for (const hashes of [REDEEMER_HASH, REDEEMER_HASH_INDEFINITE]) {
      const { source, seen } = sourceWith(() => [
        // tx_index counts the inputs in ledger order (sorted by out ref).
        { tx_index: 0, purpose: "spend", redeemer_data_hash: hashes.claim },
        { tx_index: 1, purpose: "spend", redeemer_data_hash: hashes.cancel },
        { tx_index: 2, purpose: "spend", redeemer_data_hash: hashes.revoke },
        { tx_index: 0, purpose: "reward", redeemer_data_hash: hashes.claim },
        { tx_index: 0, purpose: "mint", redeemer_data_hash: hashes.revoke },
      ]);
      const tx = await source.fetchTx(T);
      expect(tx.redeemers).toEqual({ [ref(1)]: "claim", [ref(2)]: "cancel", [ref(3)]: "revoke" });
      expect(seen.filter((p) => p.startsWith("scripts/datum/"))).toEqual([]);
    }
  });

  it("ignores a spend redeemer that is no CadenceRedeemer", async () => {
    const { source } = sourceWith(() => [{ tx_index: 0, purpose: "spend", redeemer_data_hash: "00".repeat(32) }]);
    expect((await source.fetchTx(T)).redeemers).toEqual({});
  });

  it("reads a 404 as no redeemers served", async () => {
    const { source } = sourceWith(() => {
      throw meshError(404);
    });
    expect((await source.fetchTx(T)).redeemers).toEqual({});
  });

  it.each([429, 500, 503])("rethrows a %i from the redeemers lookup instead of inferring", async (status) => {
    const { source } = sourceWith(() => {
      throw meshError(status);
    });
    await expect(source.fetchTx(T)).rejects.toBe(meshError(status));
  });

  it("rethrows a network error from the redeemers lookup", async () => {
    const reset = JSON.stringify({ code: "ECONNRESET", message: "socket hang up" });
    const { source } = sourceWith(() => {
      throw reset;
    });
    await expect(source.fetchTx(T)).rejects.toBe(reset);
  });
});

describe("blockfrostLineageSource over Yaci Store shapes", () => {
  const A = "aa".repeat(32);
  const B = "bb".repeat(32);
  const responses: Record<string, unknown> = {
    // Yaci Store: no `assets/{unit}`, history rows carry `mint_type`.
    [`assets/u1/history?order=asc`]: [{ tx_hash: A, mint_type: "MINT", quantity: 1 }],
    [`txs/${B}/utxos`]: {
      inputs: [
        { tx_hash: "cc".repeat(32), output_index: 1, address: "addr_x", amount: [] },
        { tx_hash: "cc".repeat(32), output_index: 0, address: "addr_x", amount: [] },
      ],
      outputs: [],
    },
    // Yaci Store: `validity_interval_start`/`ttl` (0 = unbounded), no invalid_*.
    [`txs/${B}`]: { hash: B, validity_interval_start: 0, ttl: 2411, invalid: false },
    // Yaci Store and Blockfrost: `redeemer_data_hash`, no data. Revoke = Constr 2 [].
    [`txs/${B}/redeemers`]: [{ tx_index: 1, purpose: "spend", redeemer_data_hash: REDEEMER_HASH.revoke }],
  };
  const fetcher = {
    get: async (path: string) => {
      if (!(path in responses)) throw new Error(`404 ${path}`);
      return responses[path];
    },
  } as unknown as Parameters<typeof blockfrostLineageSource>[0];
  const source = blockfrostLineageSource(fetcher, { slotToTime: (slot) => slot * 1000 });

  it("finds the mint in a history row tagged mint_type MINT", async () => {
    expect(await source.findMintTx("u1")).toBe(A);
  });

  it("reads ttl as the upper bound and ignores a zero lower bound", async () => {
    const tx = await source.fetchTx(B);
    expect(tx.validUntil).toBe(2_411_000);
    expect(tx.validFrom).toBeUndefined();
    expect(tx.redeemers).toEqual({ [`${"cc".repeat(32)}#1`]: "revoke" });
  });
});

describe("blockfrostLineageSource error handling", () => {
  const meshError = (status: number) => JSON.stringify({ data: { status_code: status }, headers: {}, status });
  const source = (fail: (path: string) => unknown) =>
    blockfrostLineageSource({
      get: async (path: string) => {
        throw fail(path);
      },
    } as unknown as Parameters<typeof blockfrostLineageSource>[0]);

  it("reads 404 as not found, never transport messages containing `not found` or 404 hosts", () => {
    expect(isNotFoundError(meshError(404))).toBe(true);
    expect(isNotFoundError(JSON.stringify(meshError(404)))).toBe(true);
    expect(isNotFoundError({ status_code: 404 })).toBe(true);
    expect(isNotFoundError(new Error("HTTP 404 Not Found"))).toBe(true);
    expect(isNotFoundError(new Error("404 assets/u1"))).toBe(true);
    expect(isNotFoundError(new Error("404"))).toBe(true);
    expect(isNotFoundError({ response: { status: 404 } })).toBe(true);
    expect(isNotFoundError(meshError(429))).toBe(false);
    expect(isNotFoundError(meshError(500))).toBe(false);
    expect(isNotFoundError(new Error('HTTP 503 Service Unavailable {"status":404}'))).toBe(false);
    expect(isNotFoundError(new Error('Request failed with status code 503: {"message":"HTTP 404 Not Found"}'))).toBe(false);
    expect(isNotFoundError(new Error('503 Service Unavailable {"message":"HTTP 404 Not Found"}'))).toBe(false);
    expect(isNotFoundError('{"data":{"status_code":404},"headers":{},"status":503')).toBe(false);
    expect(isNotFoundError(new Error("404:host"))).toBe(false);
    expect(isNotFoundError(new Error('"status":404.5'))).toBe(false);
    expect(isNotFoundError(JSON.stringify({ code: "ECONNRESET", message: "socket hang up" }))).toBe(false);
    expect(isNotFoundError(new Error("DNS host not found"))).toBe(false);
    expect(isNotFoundError(new Error("getaddrinfo ENOTFOUND blockfrost.io"))).toBe(false);
    expect(isNotFoundError(new Error("404.example: getaddrinfo ENOTFOUND"))).toBe(false);
    expect(isNotFoundError(new Error("status 404.example"))).toBe(false);
    expect(isNotFoundError({ message: "host not found" })).toBe(false);
    expect(isNotFoundError(new Error("status 4040"))).toBe(false);
  });

  it("rethrows DNS errors (including 404.example) and non-array payloads across redeemers, liveness and listSchedules", async () => {
    for (const dns of [new Error("DNS host not found"), new Error("404.example: getaddrinfo ENOTFOUND")]) {
      const redeemersSrc = blockfrostLineageSource({
        get: async (path: string) => {
          if (path === "txs/t1/redeemers") throw dns;
          if (path === "txs/t1/utxos") return { inputs: [], outputs: [] };
          if (path === "txs/t1") return { hash: "t1", valid_contract: true };
          throw new Error(path);
        },
      } as never);
      await expect(redeemersSrc.fetchTx("t1")).rejects.toBe(dns);

      const liveSrc = blockfrostLineageSource({
        get: async (path: string) => {
          if (path === "txs/t1/utxos") return { inputs: [], outputs: [{ output_index: 0, address: "addr_s", amount: [] }] };
          if (path.startsWith("addresses/addr_s/utxos")) throw dns;
          throw new Error(path);
        },
      } as never);
      await expect(liveSrc.findConsumingTx({ txHash: "t1", outputIndex: 0 })).rejects.toBe(dns);
    }

    const badRedeemers = blockfrostLineageSource({
      get: async (path: string) => {
        if (path === "txs/t1/redeemers") return { bad: true };
        if (path === "txs/t1/utxos") return { inputs: [], outputs: [] };
        if (path === "txs/t1") return { hash: "t1", valid_contract: true };
        throw new Error(path);
      },
    } as never);
    await expect(badRedeemers.fetchTx("t1")).rejects.toThrow(/expected an array/);

    const page1 = Array.from({ length: 100 }, (_, i) => ({ tx_hash: "ee".repeat(32), output_index: i }));
    const badLivePage2 = blockfrostLineageSource({
      get: async (path: string) => {
        if (path === "txs/t1/utxos") return { inputs: [], outputs: [{ output_index: 0, address: "addr_s", amount: [] }] };
        if (path === "addresses/addr_s/utxos?count=100&page=1") return page1;
        if (path === "addresses/addr_s/utxos?count=100&page=2") return { truncated: true };
        throw new Error(path);
      },
    } as never);
    await expect(badLivePage2.findConsumingTx({ txHash: "t1", outputIndex: 0 })).rejects.toThrow(/expected an array/);

    if (hasBundledBlueprint()) {
      const settingsRef: SettingsRef = { policyId: POLICY, tokenName: "73657474696e6773", address: WALLET_ADDR };
      const dns = new Error("404.example: getaddrinfo ENOTFOUND");
      const failingProvider = Object.assign(Object.create(BlockfrostProvider.prototype), {
        get: async () => { throw dns; },
        fetchAddressUTxOs: async () => { throw new Error("fetchAddressUTxOs must not be used"); },
      }) as never;
      await expect(
        new CadenceContract({ provider: failingProvider, network: "preprod", settings: settingsRef }).listSchedules(),
      ).rejects.toBe(dns);

      const emptyProvider = Object.assign(Object.create(BlockfrostProvider.prototype), {
        get: async () => { throw meshError(404); },
        fetchAddressUTxOs: async () => { throw new Error("fetchAddressUTxOs must not be used"); },
      }) as never;
      expect(await new CadenceContract({ provider: emptyProvider, network: "preprod", settings: settingsRef }).listSchedules()).toEqual([]);

      const offline = new OfflineFetcher();
      const offlineContract = new CadenceContract({ provider: offline as never, network: "preprod", settings: settingsRef });
      offline.addUTxOs([
        {
          input: { txHash: "aa".repeat(32), outputIndex: 0 },
          output: {
            address: offlineContract.getScripts().vestingAddress,
            amount: [{ unit: "lovelace", quantity: "3000000" }],
            plutusData: cbor(datum()),
          },
        },
      ]);
      expect(await offlineContract.listSchedules()).toHaveLength(1);
    }
  });

  it("returns null from findMintTx only when both lookups are 404", async () => {
    expect(await source(() => meshError(404)).findMintTx("u1")).toBeNull();
  });

  it.each([429, 500, 503])("rethrows a %i from findMintTx instead of reporting no mint", async (status) => {
    await expect(source(() => meshError(status)).findMintTx("u1")).rejects.toBe(meshError(status));
    // The asset endpoint is absent but the history lookup is rate-limited.
    await expect(
      source((path) => (path.endsWith("/history?order=asc") ? meshError(status) : meshError(404))).findMintTx("u1"),
    ).rejects.toBe(meshError(status));
  });
});

describe("blockfrostLineageSource consumer scan", () => {
  const origin = "01".repeat(32);
  const spender = "02".repeat(32);
  // `fetchAddressUTxOs` swallows every error into `[]` in Mesh 2.0.1: the
  // source must never call it.
  const fetcherOf = (responses: Record<string, unknown>) =>
    ({
      get: async (path: string) => {
        if (!(path in responses)) throw new Error(`404 ${path}`);
        return responses[path];
      },
      fetchAddressUTxOs: async () => {
        throw new Error("fetchAddressUTxOs must not be used: it hides 429/5xx as an empty set");
      },
    }) as unknown as Parameters<typeof blockfrostLineageSource>[0];
  const meshError = (status: number) => JSON.stringify({ data: { status_code: status }, headers: {}, status });
  const liveUtxo = (txHash: string, output_index: number) => ({ tx_hash: txHash, output_index, address: "addr_s", amount: [] });
  const page = (n: number) => `addresses/addr_s/utxos?count=100&page=${n}`;
  const spentOrigin = { [`txs/${origin}/utxos`]: { inputs: [], outputs: [{ output_index: 0, address: "addr_s", amount: [] }] } };
  const historyWithSpender = {
    [`addresses/addr_s/transactions?order=asc&count=100&page=1`]: [{ tx_hash: spender }],
    [`txs/${spender}`]: { valid_contract: true },
    [`txs/${spender}/utxos`]: { inputs: [{ tx_hash: origin, output_index: 0, address: "addr_s", amount: [] }], outputs: [] },
  };

  it("pages the live UTxO set and finds the output still unspent on a later page", async () => {
    const filler = Array.from({ length: 100 }, (_, i) => liveUtxo("ee".repeat(32), i));
    const responses = { ...spentOrigin, [page(1)]: filler, [page(2)]: [liveUtxo(origin, 0)] };
    expect(await blockfrostLineageSource(fetcherOf(responses)).findConsumingTx({ txHash: origin, outputIndex: 0 })).toBeNull();
    // A cap on pages also caps the live set: past it the source does not guess.
    await expect(
      blockfrostLineageSource(fetcherOf(responses), { maxPages: 1 }).findConsumingTx({ txHash: origin, outputIndex: 0 }),
    ).rejects.toBeInstanceOf(LineageIncompleteError);
  });

  it("reads a 404 on the live UTxO set as empty, then finds the spender in the history", async () => {
    // No `page(1)` response: the fake serves a 404 (Blockfrost, for an address with no UTxOs).
    const responses = { ...spentOrigin, ...historyWithSpender };
    expect(await blockfrostLineageSource(fetcherOf(responses)).findConsumingTx({ txHash: origin, outputIndex: 0 })).toBe(spender);
  });

  it("ignores a transaction marked invalid when attributing the spending input", async () => {
    const invalid = "03".repeat(32);
    const responses = {
      ...spentOrigin,
      ...historyWithSpender,
      [`addresses/addr_s/transactions?order=asc&count=100&page=1`]: [{ tx_hash: invalid }, { tx_hash: spender }],
      [`txs/${invalid}`]: { valid_contract: false },
      [`txs/${invalid}/utxos`]: historyWithSpender[`txs/${spender}/utxos`],
    };
    const source = blockfrostLineageSource(fetcherOf(responses));
    expect(await source.findConsumingTx({ txHash: origin, outputIndex: 0 })).toBe(spender);
    await expect(source.fetchTx(invalid)).rejects.toBeInstanceOf(LineageIncompleteError);
  });

  it("requires an explicit script validity flag to trace a candidate spender", async () => {
    const source = blockfrostLineageSource(fetcherOf({ ...spentOrigin, ...historyWithSpender, [`txs/${spender}`]: {} }));
    await expect(source.findConsumingTx({ txHash: origin, outputIndex: 0 })).rejects.toBeInstanceOf(LineageIncompleteError);
    await expect(source.fetchTx(spender)).rejects.toBeInstanceOf(LineageIncompleteError);
  });

  it.each([429, 500, 503])("rethrows a %i from the live UTxO set instead of reading it as spent", async (status) => {
    const source = blockfrostLineageSource({
      get: async (path: string) => {
        if (path === page(1)) throw meshError(status);
        return ({ ...spentOrigin, ...historyWithSpender } as Record<string, unknown>)[path];
      },
    } as unknown as Parameters<typeof blockfrostLineageSource>[0]);
    await expect(source.findConsumingTx({ txHash: origin, outputIndex: 0 })).rejects.toBe(meshError(status));
  });

  it("trusts consumed_by_tx when the API serves it, null meaning unspent", async () => {
    const spent = { [`txs/${origin}/utxos`]: { inputs: [], outputs: [{ output_index: 0, address: "addr_s", amount: [], consumed_by_tx: spender }] } };
    const unspent = { [`txs/${origin}/utxos`]: { inputs: [], outputs: [{ output_index: 0, address: "addr_s", amount: [], consumed_by_tx: null }] } };
    expect(await blockfrostLineageSource(fetcherOf(spent)).findConsumingTx({ txHash: origin, outputIndex: 0 })).toBe(spender);
    expect(await blockfrostLineageSource(fetcherOf(unspent)).findConsumingTx({ txHash: origin, outputIndex: 0 })).toBeNull();
  });

  it("pages past 99 pages, and throws LineageIncompleteError past maxPages", async () => {
    const responses: Record<string, unknown> = {
      [`txs/${origin}/utxos`]: { inputs: [], outputs: [{ output_index: 0, address: "addr_s", amount: [] }] },
      [`txs/${spender}/utxos`]: { inputs: [{ tx_hash: origin, output_index: 0, address: "addr_s", amount: [] }], outputs: [] },
      [`txs/${spender}`]: { invalid: false },
      [`txs/${"ff".repeat(32)}/utxos`]: { inputs: [], outputs: [] },
    };
    const full = Array.from({ length: 100 }, () => ({ tx_hash: "ff".repeat(32) }));
    for (let page = 1; page <= 120; page++) {
      responses[`addresses/addr_s/transactions?order=asc&count=100&page=${page}`] = full;
    }
    responses[`addresses/addr_s/transactions?order=asc&count=100&page=121`] = [{ tx_hash: spender }];
    expect(await blockfrostLineageSource(fetcherOf(responses)).findConsumingTx({ txHash: origin, outputIndex: 0 })).toBe(spender);
    await expect(
      blockfrostLineageSource(fetcherOf(responses), { maxPages: 50 }).findConsumingTx({ txHash: origin, outputIndex: 0 }),
    ).rejects.toBeInstanceOf(LineageIncompleteError);
  });

  it("reports an output that is unspent by the live UTxO set", async () => {
    const responses = { ...spentOrigin, [page(1)]: [liveUtxo(origin, 0)] };
    expect(await blockfrostLineageSource(fetcherOf(responses)).findConsumingTx({ txHash: origin, outputIndex: 0 })).toBeNull();
  });

  it("pages the address history 100 rows at a time (Yaci defaults to 10)", async () => {
    const filler = Array.from({ length: 100 }, (_, i) => ({ tx_hash: `f${i}`.padEnd(64, "0") }));
    const responses: Record<string, unknown> = {
      [`txs/${origin}/utxos`]: { inputs: [], outputs: [{ output_index: 0, address: "addr_s", amount: [] }] },
      [`addresses/addr_s/transactions?order=asc&count=100&page=1`]: filler,
      [`addresses/addr_s/transactions?order=asc&count=100&page=2`]: [{ tx_hash: spender }],
      [`txs/${spender}/utxos`]: { inputs: [{ tx_hash: origin, output_index: 0, address: "addr_s", amount: [] }], outputs: [] },
      [`txs/${spender}`]: { invalid: false },
    };
    for (const { tx_hash } of filler) responses[`txs/${tx_hash}/utxos`] = { inputs: [], outputs: [] };
    responses[page(1)] = []; // Yaci Store: an empty 200, not a 404
    const source = blockfrostLineageSource(fetcherOf(responses));
    expect(await source.findConsumingTx({ txHash: origin, outputIndex: 0 })).toBe(spender);
  });
});
