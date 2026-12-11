import {
  applyCborEncoding,
  applyParamsToScript,
  type Asset,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  mConStr0,
  mConStr1,
  mConStr2,
  mint,
  minCoin,
  type NetworkInput,
  output,
  type OutputParams,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveDataHash,
  resolveScriptHash,
  serializeData,
  serializePlutusScript,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  authorizationParts,
  credentialToData,
  type Credential,
  nftNameFromRef,
  option,
  requiredRemainder,
  type ScriptAuthorizer,
  slotStart,
  sortVestingBundle,
  type VestedAsset,
  vestedQuantity,
  type VestingDatum,
  vestingDatumToData,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";
import {
  type CadenceParams,
  type CadenceProvider,
  chainTime,
  constrFields,
  decodeSettings,
  fetchAddressUtxos,
  findSettingsUtxo,
  httpStatusOf,
  intOf,
  isNotFoundError,
  networkIdOf,
  optionOf,
  type PlutusJson,
  paymentKeyHash,
  type SettingsRef,
} from "./settings.js";

// Cadence off-chain core: the validators of ../blueprint/plutus.json
// (`cadence_vesting.spend`, `batch_cert.mint` and the `quorum_auth`
// credential used by ./smart-wallet.ts), their Plutus data codecs,
// the pure schedule math they enforce, the transaction builders, and the
// lineage verifier for certified batches. See ../../spec/cadence.md.
//
// No Node-only dependencies: safe to import from a browser. The blueprint is
// inlined at build time (scripts/bundle-blueprint.mjs).

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** The CIP-57 blueprint fields this library reads. */
export type Blueprint = {
  validators: { title: string; compiledCode: string; hash?: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Compiled code of the Cadence validators, as the blueprint holds it. */
export type CadenceValidators = {
  /** `cadence_vesting.spend` (no parameters). */
  vesting: string;
  /** `batch_cert.mint`, before its parameters are applied. */
  batchCert: string;
  /** `quorum_auth.withdraw` (also its `publish`), before its parameters are applied. */
  quorumAuth: string;
};

function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ") || "none";
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

export function getCadenceValidators(blueprint: Blueprint): CadenceValidators {
  return {
    vesting: findValidator(blueprint, "cadence_vesting.spend"),
    batchCert: findValidator(blueprint, "batch_cert.mint"),
    quorumAuth: findValidator(blueprint, "quorum_auth.withdraw"),
  };
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** The validators bundled at build time; throws if the on-chain build was missing. */
export function getBundledValidators(): CadenceValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the off-chain `just build`.",
    );
  }
  return getCadenceValidators(bundledBlueprint);
}

export type CadenceScripts = {
  vestingScript: PlutusScript;
  vestingHash: string;
  /** Enterprise address of `cadence_vesting`. */
  vestingAddress: string;
  certPolicyScript: PlutusScript;
  certPolicyId: string;
};

/**
 * The scripts bound to one Settings instance. Pure. The blueprint's
 * `compiledCode` is a flat-encoded program: it must be CBOR-wrapped before
 * hashing, or `resolveScriptHash` returns a different hash.
 */
export function cadenceScripts(
  validators: CadenceValidators,
  settings: SettingsRef,
  networkId: number,
): CadenceScripts {
  const vestingScript: PlutusScript = {
    code: applyCborEncoding(validators.vesting),
    version: LANGUAGE_VERSION,
  };
  const vestingHash = resolveScriptHash(vestingScript.code, LANGUAGE_VERSION);
  const certPolicyScript: PlutusScript = {
    code: applyParamsToScript(
      validators.batchCert,
      [vestingHash, settings.policyId, settings.tokenName],
      "Mesh",
    ),
    version: LANGUAGE_VERSION,
  };
  return {
    vestingScript,
    vestingHash,
    vestingAddress: serializePlutusScript(vestingScript, undefined, networkId).address,
    certPolicyScript,
    certPolicyId: resolveScriptHash(certPolicyScript.code, LANGUAGE_VERSION),
  };
}

// ------------------------------------------------------------------ types

/** An output reference. */
export type OutRef = { txHash: string; outputIndex: number };

/** Inline datum of every `cadence_vesting` UTxO (spec §4.2). Times are POSIX ms. */
export type CadenceDatum = {
  base: VestingDatum;
  /** `base.startTime <= cliffTime < base.endTime`. */
  cliffTime: number;
  /** null = irrevocable. */
  revoker: Credential | null;
  /** `BatchCert` asset name (hex), or "" for an uncertified direct lock. */
  batchId: string;
};

/** Inline datum of the batch receipt output holding the `BatchCert` NFT (spec §4.4). */
export type BatchReceiptDatum = {
  batchId: string;
  scheduleCount: number;
  creator: Credential;
};

/** One schedule to lock in a certified batch. */
export type ScheduleInput = {
  beneficiary: Credential;
  locker: Credential;
  revoker: Credential | null;
  /** Assets and totals; sorted on build, so any order is accepted there. */
  vesting: VestedAsset[];
  startTime: number;
  cliffTime: number;
  endTime: number;
  recoveryTime: number;
};

// ------------------------------------------------------------------ codecs

/** `batch_id = blake2b_256(cbor(seed_ref))`, as `batch_cert` derives it. */
export function computeBatchId(seedRef: OutRef): string {
  return nftNameFromRef(seedRef);
}

export function cadenceDatumToData(d: CadenceDatum): Data {
  return mConStr0([
    vestingDatumToData(d.base),
    d.cliffTime,
    option(d.revoker, credentialToData),
    d.batchId,
  ]);
}

export function batchReceiptDatumToData(d: BatchReceiptDatum): Data {
  return mConStr0([d.batchId, d.scheduleCount, credentialToData(d.creator)]);
}

export const cadenceClaimRedeemer = (): Data => mConStr0([]);
export const cadenceCancelRedeemer = (): Data => mConStr1([]);
export const cadenceRevokeRedeemer = (): Data => mConStr2([]);

/** `CertifyBatch { seed_ref }`, with `OutputReference = Constr 0 [tx_id, index]`. */
export function certifyBatchRedeemer(seedRef: OutRef): Data {
  return mConStr0([mConStr0([seedRef.txHash, seedRef.outputIndex])]);
}

function credentialOf(value: PlutusJson | undefined): Credential | null {
  const key = constrFields(value, 0, 1)?.[0]?.bytes;
  if (typeof key === "string") return { kind: "key", hash: key };
  const script = constrFields(value, 1, 1)?.[0]?.bytes;
  return typeof script === "string" ? { kind: "script", hash: script } : null;
}

function safeTime(value: PlutusJson | undefined): number | null {
  const int = intOf(value);
  if (int === null) return null;
  const n = Number(int);
  return Number.isSafeInteger(n) ? n : null;
}

function vestedAssetOf(value: PlutusJson): VestedAsset | null {
  const f = constrFields(value, 0, 3);
  const total = intOf(f?.[2]);
  if (!f || typeof f[0]?.bytes !== "string" || typeof f[1]?.bytes !== "string" || total === null) {
    return null;
  }
  return { policyId: f[0].bytes, assetName: f[1].bytes, total };
}

export function cadenceDatumFromJson(json: PlutusJson): CadenceDatum {
  const fail = (): never => {
    throw new Error("Datum is not a CadenceDatum");
  };
  const [rawBase, rawCliff, rawRevoker, rawBatch] = constrFields(json, 0, 4) ?? fail();
  const b = constrFields(rawBase, 0, 6) ?? fail();
  const beneficiary = credentialOf(b[0]) ?? fail();
  const locker = credentialOf(b[1]) ?? fail();
  const vesting = (b[2]?.list ?? fail()).map((a) => vestedAssetOf(a) ?? fail());
  const [startTime, endTime, recoveryTime, cliffTime] = [b[3], b[4], b[5], rawCliff].map(
    (t) => safeTime(t) ?? fail(),
  ) as [number, number, number, number];
  const revokerOpt = optionOf(rawRevoker);
  if (revokerOpt === undefined) fail();
  const revoker = revokerOpt === null ? null : (credentialOf(revokerOpt) ?? fail());
  const batchId = rawBatch?.bytes ?? fail();
  return {
    base: { beneficiary, locker, vesting, startTime, endTime, recoveryTime },
    cliffTime,
    revoker,
    batchId,
  };
}

/** Decode a `CadenceDatum` from Plutus data CBOR. */
export function decodeCadenceDatum(cbor: string): CadenceDatum {
  return cadenceDatumFromJson(deserializeDatum<PlutusJson>(cbor));
}

/** Decode a `BatchReceiptDatum` from Plutus data CBOR. */
export function decodeBatchReceiptDatum(cbor: string): BatchReceiptDatum {
  const f = constrFields(deserializeDatum<PlutusJson>(cbor), 0, 3);
  const count = safeTime(f?.[1]);
  const creator = credentialOf(f?.[2]);
  if (!f || typeof f[0]?.bytes !== "string" || count === null || !creator) {
    throw new Error("Datum is not a BatchReceiptDatum");
  }
  return { batchId: f[0].bytes, scheduleCount: count, creator };
}

// ------------------------------------------------------------------ math

const unitOf = (a: { policyId: string; assetName: string }) =>
  a.policyId === "" && a.assetName === "" ? "lovelace" : a.policyId + a.assetName;

function quantityOf(amount: readonly Asset[], unit: string): bigint {
  return amount.reduce((sum, a) => (a.unit === unit ? sum + BigInt(a.quantity) : sum), 0n);
}

/**
 * What the beneficiary is owed on `Revoke` at `upperNow`, per asset:
 * `owed = max(0, input_qty - unvested)`, where `unvested = total - vested` and
 * nothing vests before the cliff. Entries owed nothing are dropped; the input
 * order is kept. Mirrors `compute_frozen_bundle` in cadence_types.ak.
 */
export function computeFrozenBundle(
  vesting: readonly VestedAsset[],
  utxoAssets: readonly Asset[],
  startTime: number,
  cliffTime: number,
  endTime: number,
  upperNow: number,
): VestedAsset[] {
  return vesting.flatMap((asset) => {
    const vested =
      upperNow < cliffTime ? 0n : vestedQuantity(asset.total, startTime, endTime, upperNow);
    const unvested = asset.total - vested;
    const inputQty = quantityOf(utxoAssets, unitOf(asset));
    return inputQty > unvested ? [{ ...asset, total: inputQty - unvested }] : [];
  });
}

/** End time of a frozen continuation: `max(cliff + 1, upperNow)`. */
export function frozenEndTime(cliffTime: number, upperNow: number): number {
  return upperNow > cliffTime ? upperNow : cliffTime + 1;
}

/** The frozen continuation datum `Revoke` requires at `upperNow`. */
export function frozenDatum(
  datum: CadenceDatum,
  frozenVesting: VestedAsset[],
  upperNow: number,
): CadenceDatum {
  return {
    base: { ...datum.base, vesting: frozenVesting, endTime: frozenEndTime(datum.cliffTime, upperNow) },
    cliffTime: datum.cliffTime,
    revoker: null,
    batchId: datum.batchId,
  };
}

const HASH28 = /^[0-9a-f]{56}$/;

/** Byte-wise (policy id, asset name) order; hex compares like the bytes it encodes. */
function compareKey(a: VestedAsset, b: VestedAsset): number {
  if (a.policyId !== b.policyId) return a.policyId < b.policyId ? -1 : 1;
  if (a.assetName !== b.assetName) return a.assetName < b.assetName ? -1 : 1;
  return 0;
}

/**
 * Client-side mirror of `batch_cert`'s per-schedule checks (spec §5.2 rule 4):
 * integer times with `start <= cliff < end < recovery`; a non-empty, strictly
 * ascending bundle of positive totals; 28-byte credentials that are neither
 * the vesting script nor the cert policy. Throws on the first problem.
 */
export function validateScheduleInput(
  schedule: ScheduleInput,
  vestingHash: string,
  certPolicyId: string,
): void {
  const fail = (message: string): never => {
    throw new Error(`Invalid schedule: ${message}`);
  };
  const { startTime, cliffTime, endTime, recoveryTime } = schedule;
  for (const t of [startTime, cliffTime, endTime, recoveryTime]) {
    if (!Number.isSafeInteger(t)) fail("times must be integer POSIX milliseconds");
  }
  if (!(startTime <= cliffTime)) fail("requires start_time <= cliff_time");
  if (!(cliffTime < endTime)) fail("requires cliff_time < end_time");
  if (!(endTime < recoveryTime)) fail("requires end_time < recovery_time");

  const credentials: [string, Credential | null][] = [
    ["beneficiary", schedule.beneficiary],
    ["locker", schedule.locker],
    ["revoker", schedule.revoker],
  ];
  for (const [role, cred] of credentials) {
    if (cred === null) continue;
    if (!HASH28.test(cred.hash)) fail(`${role} must be a 28-byte hex hash`);
    if (cred.kind === "script" && cred.hash === vestingHash) {
      fail(`${role} cannot be the cadence_vesting script (it has no withdraw handler)`);
    }
    if (cred.kind === "script" && cred.hash === certPolicyId) {
      fail(`${role} cannot be the batch_cert policy (it has no withdraw handler)`);
    }
  }

  const { vesting } = schedule;
  if (vesting.length === 0) fail("the bundle needs at least one asset");
  vesting.forEach((asset, i) => {
    if (asset.total <= 0n) fail("every asset total must be positive");
    if (i > 0 && compareKey(vesting[i - 1]!, asset) >= 0) {
      fail("bundle keys must be strictly ascending by (policy id, asset name)");
    }
  });
}

/** Below this gap between `end_time` and `recovery_time`, a beneficiary has little time to claim (spec §8). */
export const MIN_RECOVERY_WINDOW_MS = 30 * 86_400_000;
/** The largest bundle the on-chain and devnet tests exercise per schedule. */
export const MAX_TESTED_BUNDLE = 2;

export type ScheduleRisk = {
  code: "short-recovery-window" | "large-bundle" | "staked-lock";
  message: string;
};

function spanText(ms: number): string {
  if (ms < 60_000) return "less than a minute";
  const [n, unit] =
    ms < 3_600_000 ? [ms / 60_000, "minute"] : ms < 86_400_000 ? [ms / 3_600_000, "hour"] : [ms / 86_400_000, "day"];
  const whole = Math.floor(n);
  return `${whole} ${unit}${whole === 1 ? "" : "s"}`;
}

/**
 * Terms `batch_cert` accepts but a beneficiary should see before trusting a
 * certified schedule (spec §8 rule 4). `lockAddress` is the schedule output's
 * address, when known.
 */
export function scheduleRisks(
  terms: { vesting: readonly VestedAsset[]; endTime: number; recoveryTime: number },
  lockAddress?: string,
): ScheduleRisk[] {
  const risks: ScheduleRisk[] = [];
  const window = terms.recoveryTime - terms.endTime;
  if (window < MIN_RECOVERY_WINDOW_MS) {
    risks.push({
      code: "short-recovery-window",
      message: `Recovery comes ${spanText(window)} after the end. After that the locker can take back anything still unclaimed, vested tokens included.`,
    });
  }
  if (terms.vesting.length > MAX_TESTED_BUNDLE) {
    risks.push({
      code: "large-bundle",
      message: `${terms.vesting.length} assets in one schedule. Claims cost more with each asset, and Cadence's tests cover up to ${MAX_TESTED_BUNDLE}.`,
    });
  }
  if (lockAddress) {
    const { stakeCredentialHash, stakeScriptCredentialHash } = deserializeAddress(lockAddress);
    const stake = stakeCredentialHash || stakeScriptCredentialHash;
    if (stake) {
      risks.push({
        code: "staked-lock",
        message: `The lock is delegated through stake credential ${stake.slice(0, 8)}…, chosen by the creator, who can collect staking rewards on the locked ADA.`,
      });
    }
  }
  return risks;
}

/** The value of an output holding `bundle`, keyed by unit. */
function bundleValue(bundle: readonly VestedAsset[]): Record<string, bigint> {
  const value: Record<string, bigint> = {};
  for (const a of bundle) value[unitOf(a)] = (value[unitOf(a)] ?? 0n) + a.total;
  return value;
}

/**
 * Split schedules into consecutive certified batches of at most `maxPerBatch`
 * (spec §8: one transaction's size and execution budget bound a batch; 20 is
 * measured to fit on the Yaci devnet). Order is kept; an empty input gives no
 * batch.
 */
export function chunkSchedules<T>(schedules: readonly T[], maxPerBatch = 20): T[][] {
  if (!Number.isSafeInteger(maxPerBatch) || maxPerBatch < 1) {
    throw new Error("maxPerBatch must be a positive integer");
  }
  const batches: T[][] = [];
  for (let i = 0; i < schedules.length; i += maxPerBatch) {
    batches.push(schedules.slice(i, i + maxPerBatch));
  }
  return batches;
}

// ------------------------------------------------------------------ builders

/** How long a `Revoke` stays valid by default: its upper bound is also "now". */
export const REVOKE_TTL_MS = 180_000;

export type CadenceContractInput = {
  /** Reads chain state and submits. Give the wallet the same provider object. */
  provider: CadenceProvider;
  /** "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)`. */
  network: NetworkInput;
  /**
   * The wallet that pays, gets the change, and signs. Leave it out for a
   * read-only contract (lineage, listing, Settings reads): its builders throw.
   */
  wallet?: TxWallet;
  /** The Settings instance `batch_cert` is bound to. */
  settings: SettingsRef;
};

/** Options shared by the spend builders. */
export type SpendOptions = {
  /**
   * How to satisfy a script credential: a withdraw-0 the library wires in, or
   * `{ manual: true }` when `extraParts` already invoke it (a Smart Wallet
   * quorum spend, see ./smart-wallet.ts).
   */
  authorizer?: ScriptAuthorizer;
  /** More parts for the same transaction. */
  extraParts?: PartEntry[];
  /**
   * Skip the client-side guards (cliff, revoker, recovery time, pause) and let
   * the validators decide. For negative tests that prove on-chain rejection.
   */
  force?: boolean;
};

export class CadenceContract {
  readonly scripts: CadenceScripts;
  readonly networkId: 0 | 1;
  private readonly provider: CadenceProvider;
  private readonly wallet: TxWallet | undefined;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;

  constructor(input: CadenceContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.networkId = networkIdOf(input.network);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.scripts = cadenceScripts(getBundledValidators(), input.settings, this.networkId);
  }

  getScripts(): CadenceScripts {
    return this.scripts;
  }

  /** The live Settings UTxO and its current parameters. */
  async readSettings(): Promise<{ utxo: UTxO; params: CadenceParams }> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (utxo === undefined) {
      throw new Error(`Settings UTxO not found at ${this.settings.address}. Run \`just settings-init\`.`);
    }
    return { utxo, params: decodeSettings(utxo.output.plutusData!, this.networkId).state.params };
  }

  /** `time` rounded down to its slot start: the exact bound a script sees. */
  alignedTime(time: number): number {
    return slotStart(this.builder, time);
  }

  private async now(): Promise<number> {
    return chainTime(this.provider);
  }

  /** `params.value` with its lovelace raised to the output's min-UTxO when below it. */
  private async minAdaValue(
    params: OutputParams & { value: Record<string, bigint> },
  ): Promise<Record<string, bigint>> {
    const { lovelace, ...tokens }: Record<string, bigint> = params.value;
    const listed = lovelace ?? 0n;
    const { params: protocol } = await this.builder.chain();
    const floor = minCoin(output({ ...params, value: tokens }), protocol);
    return { ...tokens, lovelace: listed > floor ? listed : floor };
  }

  /** An output whose lovelace is at least the min-UTxO, adding to any listed ADA. */
  private async withMinAda(params: OutputParams & { value: Record<string, bigint> }) {
    return output({ ...params, value: await this.minAdaValue(params) });
  }

  private payer(): TxWallet {
    if (this.wallet === undefined) throw new Error("This CadenceContract is read-only: give it a wallet to build transactions");
    return this.wallet;
  }

  private decodeOwn(utxo: UTxO): CadenceDatum {
    const { scriptHash } = deserializeAddress(utxo.output.address);
    if (scriptHash !== this.scripts.vestingHash) {
      throw new Error(`${utxo.input.txHash}#${utxo.input.outputIndex} is not a cadence_vesting UTxO`);
    }
    if (!utxo.output.plutusData) throw new Error("cadence_vesting UTxO has no inline datum");
    return decodeCadenceDatum(utxo.output.plutusData);
  }

  /**
   * Build the transaction that certifies a batch: it spends a wallet UTxO as
   * the one-shot seed, mints `+1 BatchCert(batch_id)`, locks every schedule
   * at `cadence_vesting`, puts the NFT in a receipt output (outside the
   * script, so the schedules stay clean) and pays `N * fee` to the treasury.
   * Returns the built, UNSIGNED transaction. Output labels `schedule:0`,
   * `schedule:1`, etc. identify the input schedule regardless of output order.
   */
  async createCertifiedBatch(
    schedules: ScheduleInput[],
    opts: {
      /** Batch creator; defaults to the wallet's payment key. */
      creator?: Credential;
      creatorAuthorizer?: ScriptAuthorizer;
      /** Where the receipt (and its NFT) goes; defaults to the wallet's change address. */
      receiptAddress?: string;
      extraParts?: PartEntry[];
      force?: boolean;
    } = {},
  ): Promise<{
    built: BuiltTx;
    batchId: string;
    certPolicyId: string;
    vestingAddress: string;
    /** `N * fee_per_schedule_lovelace`, what `batch_cert` requires. */
    requiredFeeLovelace: bigint;
    /** What the treasury output carries: the required fee, raised to its min-UTxO. */
    paidFeeLovelace: bigint;
    /** Same as `paidFeeLovelace`. */
    feeLovelace: bigint;
    datums: CadenceDatum[];
  }> {
    if (schedules.length === 0) throw new Error("A batch needs at least one schedule");
    const { utxo: settingsUtxo, params } = await this.readSettings();
    if (params.paused && !opts.force) {
      throw new Error("The protocol is paused: new batches are rejected (existing claims still work)");
    }
    const { vestingHash, vestingAddress, certPolicyScript, certPolicyId } = this.scripts;
    const sorted = schedules.map((s) => ({ ...s, vesting: sortVestingBundle(s.vesting) }));
    for (const s of sorted) validateScheduleInput(s, vestingHash, certPolicyId);

    const payer = await this.builder.readPayer(this.payer());
    const seed = payer.utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const seedRef = { txHash: seed.txHash, outputIndex: seed.outputIndex };
    const batchId = computeBatchId(seedRef);
    const creator = opts.creator ?? { kind: "key", hash: paymentKeyHash(payer.changeAddress) };

    const datums: CadenceDatum[] = sorted.map((s) => ({
      base: {
        beneficiary: s.beneficiary,
        locker: s.locker,
        vesting: s.vesting,
        startTime: s.startTime,
        endTime: s.endTime,
        recoveryTime: s.recoveryTime,
      },
      cliffTime: s.cliffTime,
      revoker: s.revoker,
      batchId,
    }));
    const scheduleOutputs = await Promise.all(
      datums.map((d, index) =>
        this.withMinAda({
          address: vestingAddress,
          value: bundleValue(d.base.vesting),
          datum: { type: "inline", data: cadenceDatumToData(d) },
          label: `schedule:${index}`,
        }),
      ),
    );
    const receipt: BatchReceiptDatum = { batchId, scheduleCount: datums.length, creator };
    // batch_cert asks for at least the required fee; a small positive fee is
    // raised to the treasury output's min-UTxO, which the ledger demands.
    const requiredFeeLovelace = BigInt(datums.length) * params.feePerScheduleLovelace;
    let paidFeeLovelace = 0n;
    if (requiredFeeLovelace > 0n) {
      const { params: protocol } = await this.builder.chain();
      const floor = minCoin(output({ address: params.treasuryAddress, value: {} }), protocol);
      paidFeeLovelace = requiredFeeLovelace > floor ? requiredFeeLovelace : floor;
    }

    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        mint.plutus({
          script: certPolicyScript,
          redeemer: { data: certifyBatchRedeemer(seedRef) },
          assets: { [batchId]: 1n },
        }),
        scheduleOutputs,
        output({
          address: opts.receiptAddress ?? payer.changeAddress,
          value: { [certPolicyId + batchId]: 1n },
          datum: { type: "inline", data: batchReceiptDatumToData(receipt) },
          label: "receipt",
        }),
        paidFeeLovelace > 0n &&
          output({ address: params.treasuryAddress, value: { lovelace: paidFeeLovelace }, label: "fee" }),
        authorizationParts(creator, opts.creatorAuthorizer),
        opts.extraParts ?? [],
      ],
      // The wallet itself (not the snapshot) so the built tx can be signed by it.
      { payer: this.payer() },
    );
    return {
      built,
      batchId,
      certPolicyId,
      vestingAddress,
      requiredFeeLovelace,
      paidFeeLovelace,
      feeLovelace: paidFeeLovelace,
      datums,
    };
  }

  /**
   * Build a `Claim`: valid from `validFrom` (default: the chain's now, rounded
   * down to a slot start, which is the bound the script sees). Before the
   * schedule's end the vested share leaves and a continuation keeps the
   * verbatim datum and the exact address; from the end on, everything leaves.
   * The claimed assets go to the wallet's change. `validUntil` (optional)
   * bounds when the transaction can land; the script does not read it.
   */
  async claimSchedule(
    utxo: UTxO,
    opts: SpendOptions & { validFrom?: number; validUntil?: number } = {},
  ): Promise<{ built: BuiltTx; validFrom: number; remainder: VestedAsset[] }> {
    const datum = this.decodeOwn(utxo);
    const validFrom = this.alignedTime(opts.validFrom ?? (await this.now()));
    if (validFrom < datum.cliffTime && !opts.force) {
      throw new Error(
        `Nothing is claimable before the cliff (${new Date(datum.cliffTime).toISOString()})`,
      );
    }
    const remainder = validFrom < datum.base.endTime ? requiredRemainder(datum.base, validFrom) : [];
    const continuation =
      remainder.length > 0
        ? await this.withMinAda({
            address: utxo.output.address,
            value: bundleValue(remainder),
            datum: { type: "inline", data: cadenceDatumToData(datum) },
            label: "continuation",
          })
        : [];
    const built = await this.builder.build(
      [
        spend.plutus({
          utxo,
          script: this.scripts.vestingScript,
          redeemer: { data: cadenceClaimRedeemer() },
        }),
        validity(opts.validUntil === undefined ? { from: validFrom } : { from: validFrom, until: opts.validUntil }),
        continuation,
        authorizationParts(datum.base.beneficiary, opts.authorizer),
        opts.extraParts ?? [],
      ],
      { payer: this.payer() },
    );
    return { built, validFrom, remainder };
  }

  /**
   * Build a `Revoke`: valid until `validUntil` (default: now + REVOKE_TTL_MS,
   * capped before the end), rounded down to a slot start so the frozen datum
   * uses the exact upper bound the script sees. Whatever the beneficiary is
   * owed stays in one frozen, irrevocable continuation at the same address.
   * The rest of the input (the unvested part) goes to `refundAddress` in an
   * explicit output, topped up to its min-UTxO by the payer when needed;
   * without `refundAddress` it goes to the wallet's change.
   */
  async revokeSchedule(
    utxo: UTxO,
    opts: SpendOptions & { validUntil?: number; refundAddress?: string } = {},
  ): Promise<{
    built: BuiltTx;
    upperNow: number;
    frozenVesting: VestedAsset[];
    frozenDatum: CadenceDatum | null;
    /** The input's value minus the frozen continuation's, per unit (empty without `refundAddress`). */
    refund: Record<string, bigint>;
  }> {
    const datum = this.decodeOwn(utxo);
    if (datum.revoker === null && !opts.force) {
      throw new Error("This schedule is irrevocable (revoker = None)");
    }
    const now = await this.now();
    const target = opts.validUntil ?? Math.min(now + REVOKE_TTL_MS, datum.base.endTime - 1);
    const upperNow = this.alignedTime(target);
    if (!opts.force && (upperNow >= datum.base.endTime || upperNow <= now)) {
      throw new Error(
        "A revoke needs an upper bound after the chain's now and before end_time; " +
          "a schedule at or past its end can only be claimed",
      );
    }
    const { base, cliffTime } = datum;
    const frozenVesting = computeFrozenBundle(
      base.vesting,
      utxo.output.amount,
      base.startTime,
      cliffTime,
      base.endTime,
      upperNow,
    );
    const frozen = frozenVesting.length > 0 ? frozenDatum(datum, frozenVesting, upperNow) : null;
    const frozenOutput = frozen && {
      address: utxo.output.address,
      value: bundleValue(frozenVesting),
      datum: { type: "inline", data: cadenceDatumToData(frozen) },
      label: "frozen",
    } satisfies OutputParams & { value: Record<string, bigint> };
    const kept = frozenOutput ? await this.minAdaValue(frozenOutput) : {};
    const continuation = frozenOutput ? output({ ...frozenOutput, value: kept }) : [];
    const refund: Record<string, bigint> = {};
    if (opts.refundAddress !== undefined) {
      for (const { unit, quantity } of utxo.output.amount) {
        const left = BigInt(quantity) - (kept[unit] ?? 0n);
        if (left > 0n) refund[unit] = (refund[unit] ?? 0n) + left;
      }
    }
    const refundOutput =
      Object.keys(refund).length > 0
        ? await this.withMinAda({ address: opts.refundAddress!, value: refund, label: "refund" })
        : [];
    const built = await this.builder.build(
      [
        spend.plutus({
          utxo,
          script: this.scripts.vestingScript,
          redeemer: { data: cadenceRevokeRedeemer() },
        }),
        validity({ until: upperNow }),
        continuation,
        refundOutput,
        datum.revoker ? authorizationParts(datum.revoker, opts.authorizer) : [],
        opts.extraParts ?? [],
      ],
      { payer: this.payer() },
    );
    return { built, upperNow, frozenVesting, frozenDatum: frozen, refund };
  }

  /**
   * Build a `Cancel`: valid from `validFrom` (default: the chain's now), which
   * must be strictly after `recovery_time`. The locker recovers everything left.
   */
  async cancelSchedule(
    utxo: UTxO,
    opts: SpendOptions & { validFrom?: number } = {},
  ): Promise<{ built: BuiltTx; validFrom: number }> {
    const datum = this.decodeOwn(utxo);
    const validFrom = this.alignedTime(opts.validFrom ?? (await this.now()));
    if (validFrom <= datum.base.recoveryTime && !opts.force) {
      throw new Error(
        `Cancel is only possible after recovery_time (${new Date(datum.base.recoveryTime).toISOString()})`,
      );
    }
    const built = await this.builder.build(
      [
        spend.plutus({
          utxo,
          script: this.scripts.vestingScript,
          redeemer: { data: cadenceCancelRedeemer() },
        }),
        validity({ from: validFrom }),
        authorizationParts(datum.base.locker, opts.authorizer),
        opts.extraParts ?? [],
      ],
      { payer: this.payer() },
    );
    return { built, validFrom };
  }

  /** The schedule UTxOs currently at the vesting address, optionally of one batch. */
  async listSchedules(batchId?: string): Promise<{ utxo: UTxO; datum: CadenceDatum }[]> {
    const utxos = await fetchAddressUtxos(this.provider, this.scripts.vestingAddress);
    return utxos.flatMap((utxo) => {
      try {
        const datum = decodeCadenceDatum(utxo.output.plutusData ?? "");
        return batchId === undefined || datum.batchId === batchId ? [{ utxo, datum }] : [];
      } catch {
        return [];
      }
    });
  }

  /** Verify a batch's lineage through this provider (see `fetchBatchLineage`). */
  fetchBatchLineage(batchId: string, opts: { slotToTime?: (slot: number) => number } = {}) {
    const slotToTime = opts.slotToTime ?? ((slot: number) => this.builder.timeAt(slot));
    return fetchBatchLineage(blockfrostLineageSource(this.provider, { slotToTime }), batchId, {
      certPolicyId: this.scripts.certPolicyId,
      vestingHash: this.scripts.vestingHash,
    });
  }
}

// ------------------------------------------------------------------ lineage

/** An output as the lineage verifier sees it. */
export type LineageUtxo = OutRef & {
  address: string;
  amount: Asset[];
  /** Inline datum CBOR, or null. */
  datum: string | null;
};

export type CadenceAction = "claim" | "cancel" | "revoke";

/** A transaction as the lineage verifier sees it. Collateral and reference inputs excluded. */
export type LineageTx = {
  txHash: string;
  inputs: LineageUtxo[];
  outputs: LineageUtxo[];
  /** The Cadence redeemer per spent input (`txHash#index`), when the source knows it. */
  redeemers?: Record<string, CadenceAction>;
  /** Validity bounds in POSIX ms, when set. */
  validFrom?: number;
  validUntil?: number;
};

/** What the verifier reads from the chain. */
export interface LineageSource {
  /** The transaction that minted `unit` (policy id + asset name), or null. */
  findMintTx(unit: string): Promise<string | null>;
  fetchTx(txHash: string): Promise<LineageTx>;
  /** The transaction that spent this output, or null while it is unspent. */
  findConsumingTx(ref: OutRef): Promise<string | null>;
}

export type ScheduleStatus = "active" | "frozen" | "claimed" | "cancelled" | "revoked" | "unknown";

export type ScheduleLineage = {
  /** The schedule output created by the BatchCert mint transaction. */
  origin: OutRef;
  /** That output's address; its stake part is the creator's choice. */
  lockAddress: string;
  datum: CadenceDatum;
  /** The batch is certified and this schedule's lineage is unambiguous. */
  certified: boolean;
  status: ScheduleStatus;
  /** The schedule's live UTxO, or null once terminal or untraceable. */
  liveUtxo: LineageUtxo | null;
  currentDatum: CadenceDatum;
  txHistory: { txHash: string; action: "create" | CadenceAction }[];
  reason?: string;
};

export type BatchLineage = {
  batchId: string;
  certified: boolean;
  mintTxHash: string;
  receipt: (BatchReceiptDatum & { address: string }) | null;
  schedules: ScheduleLineage[];
  reason?: string;
};

const refKey = (r: OutRef) => `${r.txHash}#${r.outputIndex}`;
const datumKey = (d: CadenceDatum) => serializeData(cadenceDatumToData(d), "Mesh");
const sameCredential = (a: Credential | null, b: Credential | null) =>
  a === b || (a !== null && b !== null && a.kind === b.kind && a.hash === b.hash);

function tryDecode(datum: string | null): CadenceDatum | null {
  try {
    return datum ? decodeCadenceDatum(datum) : null;
  } catch {
    return null;
  }
}

/**
 * Whether `next` is a valid frozen form of `prev` (spec §5.1 rule 6): same
 * parties, start, cliff, recovery and batch, no revoker, an end in
 * `(cliff, prev.end]`, and a bundle of positive totals over a subsequence of
 * `prev`'s keys.
 */
export function isFrozenOf(prev: CadenceDatum, next: CadenceDatum): boolean {
  const keys = prev.base.vesting.map(unitOf);
  let cursor = 0;
  const subsequence = next.base.vesting.every((a) => {
    const i = keys.indexOf(unitOf(a), cursor);
    cursor = i + 1;
    return i >= 0 && a.total > 0n;
  });
  return (
    prev.revoker !== null &&
    next.revoker === null &&
    next.batchId === prev.batchId &&
    next.cliffTime === prev.cliffTime &&
    sameCredential(next.base.beneficiary, prev.base.beneficiary) &&
    sameCredential(next.base.locker, prev.base.locker) &&
    next.base.startTime === prev.base.startTime &&
    next.base.recoveryTime === prev.base.recoveryTime &&
    next.base.endTime > prev.cliffTime &&
    next.base.endTime <= prev.base.endTime &&
    next.base.vesting.length > 0 &&
    subsequence
  );
}

/**
 * Verify a batch per spec §8: find the canonical `BatchCert(batchId)` mint,
 * check its receipt (`BatchReceiptDatum` on the mint tx itself, never a later
 * moved receipt), take the schedule outputs that very transaction created, and
 * follow each one: a 1-to-1 `Claim` continuation or a `Revoke` frozen
 * continuation keeps certification; a `Claim` valid from `end_time` on, a
 * `Cancel` or an empty `Revoke` ends it; an ambiguous continuation, or a
 * spend whose action or claim bound cannot be proven, loses it.
 */
export async function fetchBatchLineage(
  source: LineageSource,
  batchId: string,
  opts: { certPolicyId: string; vestingHash: string; maxHops?: number },
): Promise<BatchLineage> {
  const unit = opts.certPolicyId + batchId;
  const mintTxHash = await source.findMintTx(unit);
  if (mintTxHash === null) throw new Error(`No BatchCert(${batchId}) mint found`);
  const mintTx = await source.fetchTx(mintTxHash);
  const isVesting = (u: LineageUtxo) => deserializeAddress(u.address).scriptHash === opts.vestingHash;

  const problems: string[] = [];
  const holders = mintTx.outputs.filter((o) => quantityOf(o.amount, unit) > 0n);
  let receipt: BatchLineage["receipt"] = null;
  if (holders.length !== 1 || quantityOf(holders[0]!.amount, unit) !== 1n) {
    problems.push("the mint transaction must hold the BatchCert in exactly one receipt output");
  } else if (isVesting(holders[0]!)) {
    problems.push("the BatchCert sits inside a vesting output");
  } else {
    try {
      receipt = { ...decodeBatchReceiptDatum(holders[0]!.datum ?? ""), address: holders[0]!.address };
    } catch {
      problems.push("the receipt output has no BatchReceiptDatum");
    }
  }

  const scheduleOuts = mintTx.outputs.filter(isVesting);
  const decoded = scheduleOuts.map((o) => ({ out: o, datum: tryDecode(o.datum) }));
  if (decoded.some((d) => d.datum === null)) problems.push("a schedule output has no CadenceDatum");
  if (decoded.some((d) => d.datum !== null && d.datum.batchId !== batchId)) {
    problems.push("a schedule output names another batch_id");
  }
  if (receipt) {
    if (receipt.batchId !== batchId) problems.push("the receipt names another batch_id");
    if (receipt.scheduleCount !== scheduleOuts.length) {
      problems.push(
        `the receipt's schedule_count (${receipt.scheduleCount}) differs from the ${scheduleOuts.length} schedule outputs`,
      );
    }
  }
  if (scheduleOuts.length === 0) problems.push("the mint transaction created no schedules");
  const batchCertified = problems.length === 0;

  const schedules: ScheduleLineage[] = [];
  for (const { out, datum } of decoded) {
    if (datum === null) continue;
    const lineage = await traceSchedule(source, out, datum, isVesting, opts.maxHops ?? 1000);
    schedules.push(
      batchCertified
        ? lineage
        : { ...lineage, certified: false, reason: lineage.reason ?? "the batch is not certified" },
    );
  }
  return {
    batchId,
    certified: batchCertified,
    mintTxHash,
    receipt,
    schedules,
    ...(batchCertified ? {} : { reason: problems.join("; ") }),
  };
}

async function traceSchedule(
  source: LineageSource,
  origin: LineageUtxo,
  datum: CadenceDatum,
  isVesting: (u: LineageUtxo) => boolean,
  maxHops: number,
): Promise<ScheduleLineage> {
  const history: ScheduleLineage["txHistory"] = [{ txHash: origin.txHash, action: "create" }];
  let current = origin;
  let currentDatum = datum;
  let status: ScheduleStatus = "active";
  const result = (
    over: Partial<ScheduleLineage> & Pick<ScheduleLineage, "status" | "liveUtxo">,
  ): ScheduleLineage => ({
    origin: { txHash: origin.txHash, outputIndex: origin.outputIndex },
    lockAddress: origin.address,
    datum,
    certified: true,
    currentDatum,
    txHistory: history,
    ...over,
  });
  const lost = (reason: string) => result({ certified: false, status: "unknown", liveUtxo: null, reason });

  for (let hop = 0; hop < maxHops; hop++) {
    const consumer = await source.findConsumingTx(current);
    if (consumer === null) return result({ status, liveUtxo: current });
    const tx = await source.fetchTx(consumer);
    const key = datumKey(currentDatum);
    const { base } = currentDatum;
    // A claim continuation sits at the exact address (payment AND stake
    // credential) with the exact datum of the schedule it continues.
    const isSame = (u: LineageUtxo) => {
      const d = u.address === current.address ? tryDecode(u.datum) : null;
      return d !== null && datumKey(d) === key;
    };
    const vestingIns = tx.inputs.filter(isVesting);
    const vestingOuts = tx.outputs
      .filter(isVesting)
      .map((o) => ({ out: o, datum: tryDecode(o.datum) }));
    const sameIns = tx.inputs.filter(isSame);
    const sameOuts = tx.outputs.filter(isSame);

    // The redeemer when the source serves it; else only the action the
    // validator rules leave possible (spec §8). Claim needs a lower bound at
    // or after the cliff, and before end_time a continuation copying the
    // datum; Cancel a lower bound after recovery_time; Revoke a revoker and an
    // upper bound before end_time. After recovery_time a full Claim and a
    // Cancel both pass, with or without such outputs: never guessed.
    const { validFrom, validUntil } = tx;
    const explicit = tx.redeemers?.[refKey(current)];
    const inferred: CadenceAction | null =
      currentDatum.revoker !== null && validUntil !== undefined && validUntil < base.endTime && sameOuts.length === 0
        ? "revoke"
        : validFrom !== undefined &&
            validFrom >= currentDatum.cliffTime &&
            validFrom < base.endTime &&
            sameOuts.length > 0
          ? "claim"
          : validFrom !== undefined && validFrom >= base.endTime && validFrom <= base.recoveryTime
            ? "claim"
            : null;
    const action = explicit ?? inferred;
    if (action === null) return lost("transaction action cannot be verified (redeemer required when ambiguous)");
    history.push({ txHash: consumer, action });

    if (action === "cancel") {
      if (validFrom !== undefined && validFrom <= base.recoveryTime) {
        return lost("cancel validity lower bound must be after recovery_time");
      }
      return result({ status: "cancelled", liveUtxo: null });
    }
    if (action === "revoke") {
      // Replay the validator (spec §5.1 Revoke): one schedule input, a finite
      // upper bound before end_time, and exactly the frozen continuation that
      // bound and this input's value require, at the same address.
      if (vestingIns.length !== 1) return lost("a revoke spent more than one schedule");
      if (validUntil === undefined) return lost("revoke validity upper bound is missing");
      if (validUntil >= base.endTime) return lost("a revoke must end before end_time");
      const owed = computeFrozenBundle(
        base.vesting,
        current.amount,
        base.startTime,
        currentDatum.cliffTime,
        base.endTime,
        validUntil,
      );
      if (vestingOuts.length === 0) {
        if (owed.length > 0) return lost("the revoke left no frozen continuation for an owed balance");
        return result({ status: "revoked", liveUtxo: null });
      }
      const [only] = vestingOuts;
      if (
        owed.length === 0 ||
        vestingOuts.length !== 1 ||
        only!.out.address !== current.address ||
        only!.datum === null ||
        !isFrozenOf(currentDatum, only!.datum) ||
        datumKey(only!.datum) !== datumKey(frozenDatum(currentDatum, owed, validUntil))
      ) {
        return lost("the revoke continuation is not the frozen form of the schedule");
      }
      current = only!.out;
      currentDatum = only!.datum;
      status = "frozen";
      continue;
    }
    // Claim. Whether it was partial or terminal depends on its lower bound.
    if (validFrom === undefined) return lost("claim validity lower bound is missing");
    // From end_time on everything is claimable and nothing has to stay: the
    // schedule ends here, whatever outputs copy its datum.
    if (validFrom >= base.endTime) return result({ status: "claimed", liveUtxo: null });
    // Partial: certification follows only a 1-to-1 continuation (spec §8).
    if (sameIns.length !== 1 || sameOuts.length !== 1) {
      return lost("ambiguous claim: continuations cannot be matched 1-to-1 with this schedule");
    }
    current = sameOuts[0]!;
  }
  return lost(`lineage longer than ${maxHops} transactions`);
}

// --------------------------------------------------- Blockfrost-style source

/**
 * `redeemer_data_hash` (blake2b-256 of the redeemer CBOR, as Blockfrost and
 * Yaci Store serve it) of each `CadenceRedeemer`, in the definite encoding
 * Mesh writes (`d87980`) and the indefinite one (`d8799fff`) other
 * builders may write for the same `Constr n []`.
 */
const CADENCE_REDEEMER_BY_HASH: Record<string, CadenceAction> = Object.fromEntries(
  (
    [
      ["claim", cadenceClaimRedeemer()],
      ["cancel", cadenceCancelRedeemer()],
      ["revoke", cadenceRevokeRedeemer()],
    ] as const
  ).flatMap(([action, data]) => {
    const definite = serializeData(data, "Mesh");
    if (!definite.endsWith("80")) throw new Error("CadenceRedeemer is not a field-less constructor");
    const indefinite = `${definite.slice(0, -2)}9fff`;
    return [definite, indefinite].map((cbor) => [resolveDataHash(cbor, "CBOR"), action]);
  }),
);

type BfAmount = { unit: string; quantity: string };
type BfTxInfo = {
  valid_contract?: boolean;
  invalid?: boolean;
  invalid_before?: number | string | null;
  invalid_hereafter?: number | string | null;
  validity_interval_start?: number | string | null;
  ttl?: number | string | null;
};

function scriptValidity(info: BfTxInfo | undefined): boolean | undefined {
  if (info?.valid_contract === false || info?.invalid === true) return false;
  // The two indexers use opposite flags for phase-two validity.
  if (info?.valid_contract === true || info?.invalid === false) return true;
  return undefined;
}

type BfUtxo = {
  address: string;
  amount: BfAmount[];
  tx_hash?: string;
  output_index: number;
  inline_datum?: string | null;
  collateral?: boolean;
  reference?: boolean;
  consumed_by_tx?: string | null;
};

export { httpStatusOf, isNotFoundError };

/** The address history is longer than the source was allowed to read. */
export class LineageIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LineageIncompleteError";
  }
}

/**
 * A `LineageSource` over a Blockfrost-compatible API (Blockfrost, Demeter,
 * Yaci Store) through Mesh's `fetcher.get`. Redeemers are read when the API
 * serves them; otherwise the verifier infers the action from the outputs and
 * validity bounds (`slotToTime` converts the latter). Only a 404 is read as
 * "absent": rate limits, server and network errors are rethrown. `maxPages`
 * (default unbounded) caps the address-history scan; past it the source throws
 * `LineageIncompleteError` rather than guess.
 */
export function blockfrostLineageSource(
  fetcher: IFetcher,
  opts: { slotToTime?: (slot: number) => number; maxPages?: number } = {},
): LineageSource {
  const txCache = new Map<string, Promise<LineageTx>>();
  const utxoCache = new Map<string, Promise<{ inputs: BfUtxo[]; outputs: BfUtxo[] }>>();
  const infoCache = new Map<string, Promise<BfTxInfo>>();
  const infoOf = (txHash: string) => {
    if (!infoCache.has(txHash)) infoCache.set(txHash, fetcher.get(`txs/${txHash}`));
    return infoCache.get(txHash)!;
  };
  const utxosOf = (txHash: string) => {
    if (!utxoCache.has(txHash)) utxoCache.set(txHash, fetcher.get(`txs/${txHash}/utxos`));
    return utxoCache.get(txHash)!;
  };
  // `count` is explicit: Yaci Store pages 10 rows by default, Blockfrost 100.
  const PAGE = 100;
  const toAmount = (amount: BfAmount[]): Asset[] =>
    amount.map((a) => ({ unit: a.unit, quantity: String(a.quantity) }));

  /**
   * The Cadence action per spent input, from `redeemer_data_hash` alone: the
   * three redeemers are constants, so no datum lookup is needed. A 404 means
   * the API does not serve redeemers (the verifier then infers what it can);
   * any other error is rethrown, never read as "no redeemer".
   */
  async function redeemersOf(txHash: string, inputs: LineageUtxo[]) {
    const redeemers: Record<string, CadenceAction> = {};
    let list: { tx_index: number; purpose: string; redeemer_data_hash: string }[];
    try {
      list = await fetcher.get(`txs/${txHash}/redeemers`);
    } catch (error) {
      if (isNotFoundError(error)) return redeemers;
      throw error;
    }
    if (!Array.isArray(list)) {
      throw new Error(`Unexpected response from txs/${txHash}/redeemers: expected an array`);
    }
    // `tx_index` counts spent inputs in ledger order: sorted by out ref.
    const sorted = [...inputs].sort((a, b) =>
      a.txHash === b.txHash ? a.outputIndex - b.outputIndex : a.txHash < b.txHash ? -1 : 1,
    );
    for (const r of list) {
      if (r.purpose !== "spend") continue;
      const input = sorted[r.tx_index];
      const action = CADENCE_REDEEMER_BY_HASH[r.redeemer_data_hash];
      if (input && action) redeemers[refKey(input)] = action;
    }
    return redeemers;
  }

  /** Whether `ref` is in `address`'s live UTxO set, paged; only a 404 reads as empty. */
  async function isLive(address: string, ref: OutRef): Promise<boolean> {
    for (let page = 1; ; page++) {
      if (opts.maxPages !== undefined && page > opts.maxPages) {
        throw new LineageIncompleteError(
          `${address} holds more than ${opts.maxPages} pages of UTxOs: cannot tell whether ${refKey(ref)} is unspent`,
        );
      }
      let utxos: { tx_hash: string; output_index: number }[];
      try {
        utxos = await fetcher.get(`addresses/${address}/utxos?count=${PAGE}&page=${page}`);
      } catch (error) {
        if (isNotFoundError(error)) return false;
        throw error;
      }
      if (!Array.isArray(utxos)) {
        throw new Error(`Unexpected response from addresses/${address}/utxos?count=${PAGE}&page=${page}: expected an array`);
      }
      if (utxos.some((u) => u.tx_hash === ref.txHash && u.output_index === ref.outputIndex)) return true;
      if (utxos.length < PAGE) return false;
    }
  }

  async function loadTx(txHash: string): Promise<LineageTx> {
    const [utxos, info] = await Promise.all([utxosOf(txHash), infoOf(txHash)]);
    const valid = scriptValidity(info);
    if (valid !== true) {
      throw new LineageIncompleteError(valid === false
        ? `Transaction ${txHash} did not pass script validation`
        : `The indexer did not report script validity for transaction ${txHash}`);
    }
    const inputs = utxos.inputs
      .filter((i) => !i.collateral && !i.reference)
      .map((i) => ({
        txHash: i.tx_hash!,
        outputIndex: i.output_index,
        address: i.address,
        amount: toAmount(i.amount),
        datum: i.inline_datum ?? null,
      }));
    const outputs = utxos.outputs
      .filter((o) => !o.collateral)
      .map((o) => ({
        txHash,
        outputIndex: o.output_index,
        address: o.address,
        amount: toAmount(o.amount),
        datum: o.inline_datum ?? null,
      }));
    const toTime = (slot: unknown) =>
      slot !== null && slot !== undefined && opts.slotToTime ? opts.slotToTime(Number(slot)) : undefined;
    // Blockfrost: invalid_before/invalid_hereafter. Yaci Store:
    // validity_interval_start/ttl, where 0 means unbounded.
    const bound = (bf: unknown, yaci: unknown) => (bf ?? (Number(yaci) > 0 ? yaci : null));
    const validFrom = toTime(bound(info?.invalid_before, info?.validity_interval_start));
    const validUntil = toTime(bound(info?.invalid_hereafter, info?.ttl));
    return {
      txHash,
      inputs,
      outputs,
      redeemers: await redeemersOf(txHash, inputs),
      ...(validFrom !== undefined ? { validFrom } : {}),
      ...(validUntil !== undefined ? { validUntil } : {}),
    };
  }

  return {
    async findMintTx(unit) {
      try {
        const asset = await fetcher.get(`assets/${unit}`);
        if (asset?.initial_mint_tx_hash) return asset.initial_mint_tx_hash as string;
      } catch (error) {
        // Absent (or not served, as on Yaci Store): read the history instead.
        if (!isNotFoundError(error)) throw error;
      }
      try {
        // Blockfrost tags rows `action: "minted"`, Yaci Store `mint_type: "MINT"`.
        const history: { tx_hash: string; action?: string; mint_type?: string }[] =
          await fetcher.get(`assets/${unit}/history?order=asc`);
        if (!Array.isArray(history)) {
          throw new Error(`Unexpected response from assets/${unit}/history?order=asc: expected an array`);
        }
        return history.find((h) => h.action === "minted" || h.mint_type === "MINT")?.tx_hash ?? null;
      } catch (error) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
    },
    fetchTx(txHash) {
      if (!txCache.has(txHash)) txCache.set(txHash, loadTx(txHash));
      return txCache.get(txHash)!;
    },
    async findConsumingTx(ref) {
      const { outputs } = await utxosOf(ref.txHash);
      const out = outputs.find((o) => o.output_index === ref.outputIndex);
      if (!out) throw new Error(`Output ${refKey(ref)} not found`);
      // Blockfrost names the spender (a string) or states it is unspent (null).
      if (typeof out.consumed_by_tx === "string") return out.consumed_by_tx;
      if (out.consumed_by_tx === null) return null;
      // The API does not say who spent it: is it still unspent? (Not through
      // `fetchAddressUTxOs`, which turns every error into an empty set.)
      if (await isLive(out.address, ref)) return null;
      // Scan the whole address history for the spender, until a short page.
      let unverified: string | undefined;
      for (let page = 1; ; page++) {
        if (opts.maxPages !== undefined && page > opts.maxPages) {
          throw new LineageIncompleteError(
            `Output ${refKey(ref)} is spent, but its spender is not in the first ${opts.maxPages} pages of ${out.address}'s history`,
          );
        }
        const txs: { tx_hash: string }[] = await fetcher.get(
          `addresses/${out.address}/transactions?order=asc&count=${PAGE}&page=${page}`,
        );
        if (!Array.isArray(txs)) {
          throw new Error(
            `Unexpected response from addresses/${out.address}/transactions?order=asc&count=${PAGE}&page=${page}: expected an array`,
          );
        }
        for (const { tx_hash } of txs) {
          const { inputs } = await utxosOf(tx_hash);
          if (inputs.some((i) => !i.collateral && !i.reference && i.tx_hash === ref.txHash && i.output_index === ref.outputIndex)) {
            const valid = scriptValidity(await infoOf(tx_hash));
            if (valid === true) return tx_hash;
            if (valid === undefined) unverified ??= tx_hash;
          }
        }
        if (txs.length < PAGE) break;
      }
      if (unverified) {
        throw new LineageIncompleteError(`The indexer did not report script validity for candidate spender ${unverified}`);
      }
      throw new Error(`Output ${refKey(ref)} is spent but its spending transaction was not found`);
    },
  };
}
