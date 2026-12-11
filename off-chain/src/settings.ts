import {
  type Asset,
  BlockfrostProvider,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  networkConfig,
  type NetworkInput,
  type PartEntry,
  resolveScriptHash,
  serializeAddressObj,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import {
  addressToData,
  applyParts,
  type Credential,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type ScriptAuthorizer,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator that batch_cert reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together.
//
// Cadence's protocol parameters live in a contracts-library `settings_typed`
// instance whose `current` value is `ProtocolSettings { params: CadenceParams }`
// (spec §4.1). `batch_cert` reads it as a reference input: `paused` halts new
// batches only, and every schedule pays `fee_per_schedule_lovelace` to
// `treasury_address`. Changing it takes two transactions: `propose` writes the
// new value as pending, and `apply` makes it current once `applyDelay` ms have
// passed since the proposal's validity window closed.
//
// No Node-only dependencies: safe to import from a browser.

/** Reads chain state and submits. Give a MeshWallet the same provider object. */
export type CadenceProvider = IFetcher & ISubmitter;

/**
 * How long a propose transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 180_000;

/**
 * Lovelace locked with a settings NFT. contracts-library defaults to 1.5 ADA,
 * which is below the min-UTxO of a datum carrying an address (or a 3-member
 * WalletConfig); propose/apply keep the value, so set it once at launch.
 */
export const SETTINGS_MIN_LOVELACE = 3_000_000n;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

/** Cadence protocol parameters (spec §4.1). */
export type CadenceParams = {
  /** Halts new certified batches only; existing schedules can always be claimed. */
  paused: boolean;
  /** Flat certification fee per schedule, in lovelace (>= 0). */
  feePerScheduleLovelace: bigint;
  /** Bech32 address the fee is paid to. */
  treasuryAddress: string;
};

/**
 * Everything needed to re-derive a Settings instance: its one-shot seed UTxO,
 * the credential that may propose, apply and close changes, and the apply
 * delay. Persist it (see `saveDeployment` in ./node.ts); `batch_cert` is bound
 * to it. Give `auth` (any credential, e.g. an M-of-N native script) or, for a
 * single-key instance, `authKeyHash`; `auth` wins when both are set.
 */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply changes (single-key instances). */
  authKeyHash?: string;
  /** Credential allowed to propose, apply and close changes. */
  auth?: Credential;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/** The settings NFT (policy id + hex token name) and the address holding it. */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/** The current value and any pending proposal. */
export type SettingsState = {
  params: CadenceParams;
  pending: { params: CadenceParams; applyAfter: number } | null;
};

/** The credential that may propose, apply and close a deployment's changes. */
export function settingsAuth(deployment: SettingsDeployment): Credential {
  if (deployment.auth) return deployment.auth;
  if (deployment.authKeyHash) return { kind: "key", hash: deployment.authKeyHash };
  throw new Error("SettingsDeployment requires `auth` or `authKeyHash`");
}

/** The contracts-library parameters of a deployment. */
export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = settingsAuth(deployment);
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/**
 * The parameterised settings script. The typed variant only accepts values
 * shaped `Constr(0, [_])`, which `ProtocolSettings` is.
 */
export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

/** The settings NFT and address `batch_cert` reads. */
export function settingsRefFor(deployment: SettingsDeployment, networkId: number): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

function validHttpStatus(n: unknown): number | undefined {
  return typeof n === "number" && Number.isInteger(n) && n >= 100 && n <= 599 ? n : undefined;
}

/**
 * The HTTP status of an error thrown by a Mesh provider (which throws valid
 * `JSON.stringify(...)` envelopes, sometimes nested), an axios error, a plain
 * status object, or an Error whose message starts with an HTTP status line
 * (`404 ...`, `HTTP 404 ...`, `Request failed with status code 404`).
 * Malformed/truncated JSON and unstructured text return `undefined` (never
 * guessed as 404).
 */
export function httpStatusOf(error: unknown): number | undefined {
  let value: unknown = error;
  for (let depth = 0; depth < 4; depth++) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (/^[1-5]\d{2}$/.test(trimmed)) return Number(trimmed);
      if (trimmed.startsWith("{") || trimmed.startsWith('"')) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed !== null && (typeof parsed === "object" || typeof parsed === "string")) {
            value = parsed;
            continue;
          }
        } catch {
          // Malformed or truncated JSON: never scrape fields from it.
          return undefined;
        }
      }
      // Strictly anchored leading status line only — never scan inside bodies.
      const leading =
        /^(?:HTTP(?:\/\d(?:\.\d)?)?\s+|Request failed with status code\s+)([1-5]\d{2})(?=\s|$|:)|^([1-5]\d{2})(?=\s|$)/i.exec(
          trimmed,
        );
      return leading ? Number(leading[1] ?? leading[2]) : undefined;
    }
    if (value !== null && typeof value === "object") {
      const o = value as {
        status?: unknown;
        statusCode?: unknown;
        status_code?: unknown;
        response?: { status?: unknown };
        data?: { status_code?: unknown };
      };
      const status =
        validHttpStatus(o.status) ??
        validHttpStatus(o.statusCode) ??
        validHttpStatus(o.response?.status) ??
        validHttpStatus(o.status_code) ??
        validHttpStatus(o.data?.status_code);
      if (status !== undefined) return status;
      if (value instanceof Error) {
        value = value.message;
        continue;
      }
    }
    return undefined;
  }
  return undefined;
}

/**
 * Whether an error is an explicit HTTP 404 from the chain indexer, as opposed
 * to a transport failure (`DNS host not found`, `ENOTFOUND`), rate limit (429),
 * or server error (5xx) that must propagate rather than look like "empty".
 */
export function isNotFoundError(error: unknown): boolean {
  return httpStatusOf(error) === 404;
}

type AddressUtxoRow = {
  tx_hash: string;
  output_index: number;
  address?: string;
  amount: { unit: string; quantity: string | number }[];
  data_hash?: string | null;
  inline_datum?: string | null;
  reference_script_hash?: string | null;
};

/**
 * Fetch live UTxOs at `address` (optionally filtered to `asset`) through
 * `fetcher.get`, bypassing Mesh's `fetchAddressUTxOs` which swallows every
 * HTTP/network error into `[]`. Treats only HTTP 404 as empty; rethrows
 * rate limits, 5xx, and transport failures.
 */
export async function fetchAddressUtxosStrict(
  fetcher: IFetcher,
  address: string,
  asset?: string,
): Promise<UTxO[]> {
  const PAGE = 100;
  const basePath = asset ? `addresses/${address}/utxos/${asset}` : `addresses/${address}/utxos`;
  const result: UTxO[] = [];
  for (let page = 1; ; page++) {
    let rows: AddressUtxoRow[];
    try {
      rows = await fetcher.get(`${basePath}?count=${PAGE}&page=${page}`);
    } catch (error) {
      if (isNotFoundError(error)) return result;
      throw error;
    }
    if (!Array.isArray(rows)) {
      throw new Error(`Unexpected response from ${basePath}?count=${PAGE}&page=${page}: expected an array of UTxOs`);
    }
    if (rows.length === 0) break;
    for (const row of rows) {
      const amount: Asset[] = (Array.isArray(row.amount) ? row.amount : []).map((a) => ({
        unit: a.unit,
        quantity: String(a.quantity),
      }));
      result.push({
        input: { txHash: row.tx_hash, outputIndex: row.output_index },
        output: {
          address: row.address ?? address,
          amount,
          ...(row.data_hash ? { dataHash: row.data_hash } : {}),
          ...(row.inline_datum ? { plutusData: row.inline_datum } : {}),
          ...(row.reference_script_hash ? { scriptHash: row.reference_script_hash } : {}),
        },
      });
    }
    if (rows.length < PAGE) break;
  }
  return result;
}

/**
 * Fetch live UTxOs at `address` (optionally filtered to `asset`), bypassing
 * Mesh's error-swallowing `fetchAddressUTxOs` for Blockfrost/Demeter/Yaci and
 * `get`-only fetchers, while preserving `IFetcher.fetchAddressUTxOs` callers
 * such as `OfflineFetcher`.
 */
export async function fetchAddressUtxos(
  fetcher: IFetcher,
  address: string,
  asset?: string,
): Promise<UTxO[]> {
  const usesBlockfrostRoute =
    fetcher instanceof BlockfrostProvider ||
    fetcher instanceof YaciProvider ||
    typeof fetcher.fetchAddressUTxOs !== "function";
  return usesBlockfrostRoute
    ? fetchAddressUtxosStrict(fetcher, address, asset)
    : fetcher.fetchAddressUTxOs(address, asset);
}

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetchAddressUtxos(
    fetcher,
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

/**
 * `ProtocolSettings { params: CadenceParams { paused, fee, treasury } }` as
 * Plutus data: `Constr 0 [Constr 0 [Bool, Int, Address]]`, where `False` is
 * `Constr 0 []` and `True` is `Constr 1 []`.
 */
export function protocolSettingsToData(params: CadenceParams): Data {
  if (params.feePerScheduleLovelace < 0n) {
    throw new Error("feePerScheduleLovelace must be >= 0 (batch_cert rejects a negative fee)");
  }
  return mConStr0([
    mConStr0([
      params.paused ? mConStr1([]) : mConStr0([]),
      params.feePerScheduleLovelace,
      addressToData(params.treasuryAddress),
    ]),
  ]);
}

/** Plutus data as `deserializeDatum` returns it (constructors and ints may be bigint). */
export type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

/**
 * A Plutus constructor index, or null for any other value. Every JS object
 * inherits a `constructor` property, so check its type, not its presence.
 */
export function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

/** The fields of `Constr index [..]` with exactly `arity` fields, or null. */
export function constrFields(
  value: PlutusJson | undefined,
  index: number,
  arity: number,
): PlutusJson[] | null {
  if (constrIndex(value) !== index || !Array.isArray(value?.fields)) return null;
  return value.fields.length === arity ? value.fields : null;
}

/** A Plutus integer as a bigint, or null. */
export function intOf(value: PlutusJson | undefined): bigint | null {
  const int = value?.int;
  return typeof int === "bigint" || typeof int === "number" ? BigInt(int) : null;
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None; undefined if neither. */
export function optionOf(value: PlutusJson | undefined): PlutusJson | null | undefined {
  const some = constrFields(value, 0, 1);
  if (some) return some[0]!;
  return constrFields(value, 1, 0) ? null : undefined;
}

function boolOf(value: PlutusJson | undefined): boolean | null {
  if (constrFields(value, 0, 0)) return false;
  if (constrFields(value, 1, 0)) return true;
  return null;
}

const NOT_SETTINGS = "Settings value is not a ProtocolSettings record";

/**
 * Rebuild a bech32 address from Plutus `Address` data
 * (`Constr 0 [payment_credential, Option<StakeCredential>]`). The network id is
 * not part of the Plutus representation, so the caller supplies it.
 */
export function addressFromData(value: PlutusJson | undefined, networkId: number): string {
  const fields = constrFields(value, 0, 2);
  const isCredential = (c: PlutusJson | undefined) =>
    (constrFields(c, 0, 1) ?? constrFields(c, 1, 1))?.[0]?.bytes !== undefined;
  if (!fields || !isCredential(fields[0])) throw new Error("not a Plutus Address");
  const stake = optionOf(fields[1]);
  if (stake === undefined) throw new Error("not a Plutus Address");
  // Only inline stake credentials (`Inline(cred)` = Constr 0 [cred]) are supported.
  if (stake !== null && !isCredential(constrFields(stake, 0, 1)?.[0])) {
    throw new Error("pointer stake addresses are not supported");
  }
  return serializeAddressObj(value as never, networkId);
}

/** Decode `ProtocolSettings` from its JSON form. */
export function cadenceParamsFromJson(value: PlutusJson | undefined, networkId: number): CadenceParams {
  const params = constrFields(constrFields(value, 0, 1)?.[0], 0, 3);
  if (!params) throw new Error(NOT_SETTINGS);
  const paused = boolOf(params[0]);
  const fee = intOf(params[1]);
  if (paused === null || fee === null || fee < 0n) throw new Error(NOT_SETTINGS);
  let treasuryAddress: string;
  try {
    treasuryAddress = addressFromData(params[2], networkId);
  } catch {
    throw new Error(NOT_SETTINGS);
  }
  return { paused, feePerScheduleLovelace: fee, treasuryAddress };
}

/** Decode a `ProtocolSettings` value given as Plutus data CBOR. */
export function decodeProtocolSettings(cbor: string, networkId: number): CadenceParams {
  return cadenceParamsFromJson(deserializeDatum<PlutusJson>(cbor), networkId);
}

/** Decode the Settings UTxO's inline datum. */
export function decodeSettings(
  datumCbor: string,
  networkId: number,
): { state: SettingsState; datum: SettingsDatum } {
  const fields = constrFields(deserializeDatum<PlutusJson>(datumCbor), 0, 3);
  if (!fields) throw new Error("Not a contracts-library SettingsDatum");
  const [current, next, nextApply] = fields;
  const params = cadenceParamsFromJson(current, networkId);
  const nextValue = optionOf(next);
  const nextApplyValue = intOf(optionOf(nextApply) ?? undefined);
  const pending =
    nextValue && nextApplyValue !== null
      ? { params: cadenceParamsFromJson(nextValue, networkId), applyAfter: Number(nextApplyValue) }
      : null;
  return {
    state: { params, pending },
    datum: {
      current: protocolSettingsToData(params),
      next: pending ? protocolSettingsToData(pending.params) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

/** The payment key hash behind an address. */
export function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`${address} has no payment key`);
  return pubKeyHash;
}

/** 0 for test networks, 1 for mainnet. */
export function networkIdOf(network: NetworkInput): 0 | 1 {
  return networkConfig(network).networkId === 1 ? 1 : 0;
}

export type SettingsInput = {
  /** Reads chain state and submits. Give the wallet the same provider object. */
  provider: CadenceProvider;
  /** The wallet that pays, signs, and holds the key that may change Settings. */
  wallet: TxWallet;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)` (see
   * `resolveNetwork` in ./node.ts). Its slot clock turns validity ranges into
   * slots, and the local evaluator runs the scripts on it.
   */
  network: NetworkInput;
};

/**
 * Build the transaction that launches a new Settings instance owned by the
 * wallet's key: it spends a wallet UTxO as the one-shot seed, mints the
 * settings NFT and locks it with `params`. Returns the built, UNSIGNED
 * transaction (`await built.sign()` then `await built.submit()`) and the
 * deployment to persist once it is submitted.
 */
export async function launchSettings(
  input: SettingsInput & { params: CadenceParams; applyDelay?: number; extraParts?: PartEntry[] },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };

  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: { current: protocolSettingsToData(input.params), next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkIdOf(input.network),
    minUtxoLovelace: SETTINGS_MIN_LOVELACE,
  });
  const built = await builder.build([parts, input.extraParts ?? []], { payer: input.wallet });
  return { built, deployment };
}

/** A launched Settings instance: read it, propose a change, apply it. */
export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;
  private readonly networkId: 0 | 1;
  private readonly proposeTtlMs: number;
  private readonly authorization: { authorizer?: ScriptAuthorizer; extraParts: PartEntry[] };

  /**
   * `proposeTtlMs` (default PROPOSE_TTL_MS) is how long a proposal stays valid;
   * apply waits for it. A deployment governed by a script credential needs
   * `authorization` (e.g. `governanceAuthorizerParts` in ./smart-wallet.ts).
   */
  constructor(
    input: SettingsInput & {
      deployment: SettingsDeployment;
      proposeTtlMs?: number;
      authorization?: { authorizer: ScriptAuthorizer; extraParts?: PartEntry[] };
    },
  ) {
    this.input = input;
    this.authorization = {
      ...(input.authorization ? { authorizer: input.authorization.authorizer } : {}),
      extraParts: input.authorization?.extraParts ?? [],
    };
    this.proposeTtlMs = input.proposeTtlMs ?? PROPOSE_TTL_MS;
    this.deployment = input.deployment;
    this.networkId = networkIdOf(input.network);
    this.ref = settingsRefFor(input.deployment, this.networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The Settings UTxO and its decoded datum. */
  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.ref.address}. Launch it first (\`just settings-init\`).`,
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!, this.networkId) };
  }

  /** The current value and any pending proposal. */
  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  /**
   * Build the transaction that proposes `params`, valid from `now` (default:
   * the chain's). Returns the built, UNSIGNED transaction and the earliest time
   * (POSIX ms) it can be applied.
   */
  async proposeParams(
    params: CadenceParams,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const timing = { validFrom, applyDelay: this.deployment.applyDelay, ttlMs: this.proposeTtlMs };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: protocolSettingsToData(params),
      proposeAuth: settingsAuth(this.deployment),
      ...(this.authorization.authorizer ? { authorizer: this.authorization.authorizer } : {}),
    });
    const built = await this.builder.build([parts, this.authorization.extraParts], { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /** Propose the current parameters with only `paused` changed. */
  async proposePaused(
    paused: boolean,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const { params } = await this.read();
    return this.proposeParams({ ...params, paused }, now);
  }

  /**
   * Build the transaction that makes the pending proposal current, valid from
   * `now` (default: the chain's). Fails if there is none, or if that time has
   * not reached its `applyAfter`. Returns the built, UNSIGNED transaction.
   */
  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: settingsAuth(this.deployment),
      ...(this.authorization.authorizer ? { authorizer: this.authorization.authorizer } : {}),
    });
    return this.builder.build([parts, this.authorization.extraParts], { payer: this.input.wallet });
  }
}
