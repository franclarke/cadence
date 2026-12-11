import {
  applyParamsToScript,
  type BuiltTx,
  certificate,
  deserializeDatum,
  guard,
  type IFetcher,
  mConStr0,
  type NativeScript,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveNativeScriptHash,
  resolveScriptHash,
  serializeRewardAddress,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
  withdrawal,
} from "@meshsdk/core";
import {
  type Credential,
  feeCapScript,
  launchParts,
  registerWithdrawalScript,
  type ScriptAuthorizer,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  type WalletConfig,
  walletConfigToData,
  type WalletDatum,
  walletMintParts,
  walletSpendParts,
} from "@contracts-library/meshjs";

import { getBundledValidators, LANGUAGE_VERSION } from "./cadence.js";
import {
  constrFields,
  fetchAddressUtxos,
  findSettingsUtxo,
  intOf,
  isNotFoundError,
  networkIdOf,
  paymentKeyHash,
  type PlutusJson,
  SETTINGS_MIN_LOVELACE,
  type SettingsDeployment,
  type SettingsInput,
  settingsParams,
  type SettingsRef,
} from "./settings.js";

// An organizational M-of-N `locker` / `revoker` / batch `creator` (spec §5.3).
//
// The members and threshold live in a plain contracts-library `settings`
// instance (`WalletConfig` has two fields, so not the typed variant). The
// Cadence credential is `Script(quorumAuthHash)`: Cadence's own `quorum_auth`
// withdraw-0 script, bound to that `WalletConfig`, which succeeds only when
// `threshold` distinct members sign. Build the Cadence transaction with the
// `authorizer` and `extraParts` of `quorumAuthorizerParts(...)`.
//
// Who may change those rules, or close the instance, must be the quorum too,
// never one key: the `WalletConfig` settings' `proposeAuth`/`applyAuth` and
// the Smart Wallet's `admin` are the M-of-N native script
// `atLeast(threshold, sorted members)` (`quorumGovernanceCredential`), run as
// a withdraw-0 once `registerGovernanceScript` has registered it.
//
// The treasury itself is contracts-library's Smart Wallet (spend + mint
// multivalidator) with `fee_cap` as its delegated spender. `fee_cap` is NOT a
// safe Cadence credential: its withdraw handler only checks that the wallet
// UTxO is spent, and a wallet `Deposit` (no depositors) needs no signature.
//
// No Node-only dependencies: safe to import from a browser.

/** Asset name of the wallet's identifying NFT: "WALLET". */
export const WALLET_TOKEN_NAME = "57414c4c4554";

/**
 * Default `fee_cap`: spends may pay at most 5 ADA in fees. A Cadence
 * transaction composed with a quorum spend runs several scripts, so leave
 * headroom: a cap below the real fee blocks every spend.
 */
export const DEFAULT_MAX_FEE = 5_000_000;

/** Everything needed to re-derive a Smart Wallet deployment. */
export type SmartWalletDeployment = {
  /** The plain settings instance holding `WalletConfig`. */
  config: SettingsDeployment;
  /** One-shot seed of the wallet NFT. */
  seedUtxo: { txHash: string; outputIndex: number };
  walletTokenName: string;
  /** May mint, update and close the wallet. */
  admin: Credential;
  /** `fee_cap` parameter, in lovelace. */
  maxFee: number;
};

export type SmartWalletScripts = {
  configScript: PlutusScript;
  configRef: SettingsRef;
  walletScript: PlutusScript;
  walletHash: string;
  walletAddress: string;
  walletTokenName: string;
  /** The treasury's delegated spender; never a Cadence credential. */
  feeCapScript: PlutusScript;
  feeCapHash: string;
  /** `quorum_auth` bound to this wallet's `WalletConfig`. */
  quorumAuthScript: PlutusScript;
  quorumAuthHash: string;
  /** The credential to put in a Cadence datum: `Script(quorumAuthHash)`. */
  credential: Credential;
};

/** The `WalletConfig` Settings NFT `quorum_auth` reads. */
export type WalletSettingsRef = Pick<SettingsRef, "policyId" | "tokenName">;

/**
 * `quorum_auth` (the bundled blueprint's `quorum_auth.withdraw`) with its
 * `(settings_policy, settings_token_name)` parameters applied. Pure.
 */
export function quorumAuthScript(walletSettingsRef: WalletSettingsRef): PlutusScript {
  return {
    code: applyParamsToScript(
      getBundledValidators().quorumAuth,
      [walletSettingsRef.policyId, walletSettingsRef.tokenName],
      "Mesh",
    ),
    version: LANGUAGE_VERSION,
  };
}

/** Hash of `quorum_auth` for a `WalletConfig`: the Cadence credential's script hash. */
export function quorumAuthHash(walletSettingsRef: WalletSettingsRef): string {
  return resolveScriptHash(quorumAuthScript(walletSettingsRef).code, LANGUAGE_VERSION);
}

/**
 * The Conway `RegisterCredential` certificate (with the `quorum_auth`
 * `publish` witness) every withdraw-0 script needs once before its first use.
 * The payer funds the stake deposit.
 */
export function registerQuorumAuthParts(quorumScript: PlutusScript): PartEntry {
  return registerWithdrawalScript(quorumScript);
}

/**
 * How to satisfy `Script(quorumAuthHash)` in a Cadence transaction: the
 * `authorizer` wires the withdraw-0 (pass it as the builder's `authorizer`),
 * and `extraParts` add the `WalletConfig` reference input plus one required
 * signer per member in `signers`. Each signer's wallet must sign the built
 * transaction; fewer than `threshold` and `quorum_auth` rejects it.
 */
export async function quorumAuthorizerParts(input: {
  fetcher: IFetcher;
  configRef: SettingsRef;
  quorumScript: PlutusScript;
  signers: string[];
}): Promise<{ authorizer: ScriptAuthorizer; extraParts: PartEntry[] }> {
  const configUtxo = await findSettingsUtxo(input.fetcher, input.configRef);
  if (configUtxo === undefined) {
    throw new Error(`WalletConfig settings not found at ${input.configRef.address}`);
  }
  return {
    authorizer: { scriptCbor: input.quorumScript.code, redeemer: mConStr0([]) },
    extraParts: [
      referenceInput({ utxo: configUtxo, label: "walletConfig" }),
      ...input.signers.map((keyHash) => guard.pubKey({ keyHash })),
    ],
  };
}

/**
 * The current `WalletConfig` of a plain contracts-library settings UTxO's
 * inline datum (`SettingsDatum { current: Constr 0 [members, threshold], .. }`).
 * Pure; throws when the datum has another shape.
 */
export function decodeWalletConfig(datumCbor: string): WalletConfig {
  const fail = (): never => {
    throw new Error("Not a WalletConfig settings datum");
  };
  const settings = constrFields(deserializeDatum<PlutusJson>(datumCbor), 0, 3) ?? fail();
  const [membersData, thresholdData] = constrFields(settings[0], 0, 2) ?? fail();
  const members = (membersData?.list ?? fail()).map((m) => (typeof m.bytes === "string" ? m.bytes : fail()));
  const threshold = intOf(thresholdData) ?? fail();
  if (threshold > BigInt(Number.MAX_SAFE_INTEGER)) fail();
  return { members, threshold: Number(threshold) };
}

/** The wallet's datum: `fee_cap` as its only (stateless) spender. */
function walletDatum(feeCapHash: string): WalletDatum {
  return { spenders: [{ scriptHash: feeCapHash, data: 0 }], depositors: [] };
}

/** The NFT and address of the plain settings instance holding a `WalletConfig`. Pure. */
export function walletConfigRef(config: SettingsDeployment, networkId: number): SettingsRef {
  const script = settingsScript(settingsParams(config));
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

/** Derive every script of a deployment. Pure. */
export function smartWalletScripts(
  deployment: SmartWalletDeployment,
  networkId: number,
): SmartWalletScripts {
  const configScript = settingsScript(settingsParams(deployment.config));
  const configPolicy = resolveScriptHash(configScript.code, configScript.version);
  const walletScript = smartWalletScript({
    seedUtxo: deployment.seedUtxo,
    settingsPolicy: configPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: deployment.walletTokenName,
    admin: deployment.admin,
  });
  const walletHash = resolveScriptHash(walletScript.code, walletScript.version);
  const cap = feeCapScript({
    wallet: { kind: "script", hash: walletHash },
    walletTokenName: deployment.walletTokenName,
    maxFee: deployment.maxFee,
  });
  const feeCapHash = resolveScriptHash(cap.code, cap.version);
  const quorum = quorumAuthScript({ policyId: configPolicy, tokenName: SETTINGS_TOKEN_NAME });
  const quorumHash = resolveScriptHash(quorum.code, quorum.version);
  return {
    configScript,
    configRef: {
      policyId: configPolicy,
      tokenName: SETTINGS_TOKEN_NAME,
      address: settingsScriptAddress(configScript, networkId),
    },
    walletScript,
    walletHash,
    walletAddress: smartWalletScriptAddress(walletScript, networkId),
    walletTokenName: deployment.walletTokenName,
    feeCapScript: cap,
    feeCapHash,
    quorumAuthScript: quorum,
    quorumAuthHash: quorumHash,
    credential: { kind: "script", hash: quorumHash },
  };
}

// ------------------------------------------------ M-of-N governance (§5.3)

const HASH28 = /^[0-9a-f]{56}$/;

/**
 * The native script that governs a `WalletConfig` and its Smart Wallet:
 * `atLeast(threshold)` over one `sig` per distinct member, sorted, so the
 * same members and threshold always give the same credential. Pure; throws
 * on a malformed member or a threshold outside `1..distinct members`.
 */
export function quorumGovernanceScript(config: WalletConfig): NativeScript {
  for (const member of config.members) {
    if (!HASH28.test(member)) {
      throw new Error(`WalletConfig member ${member} is not a payment key hash (56 lowercase hex)`);
    }
  }
  const uniqueMembers = [...new Set(config.members)].sort();
  const { threshold } = config;
  if (!(Number.isInteger(threshold) && threshold > 0 && threshold <= uniqueMembers.length)) {
    throw new Error("WalletConfig needs an integer 0 < threshold <= number of distinct members");
  }
  return {
    type: "atLeast",
    required: threshold,
    scripts: uniqueMembers.map((keyHash) => ({ type: "sig", keyHash })),
  };
}

/** `Script(hash of quorumGovernanceScript(config))`. Pure. */
export function quorumGovernanceCredential(config: WalletConfig): Credential {
  return { kind: "script", hash: resolveNativeScriptHash(quorumGovernanceScript(config)) };
}

/** Distinct signers, checked to hold `threshold` distinct members unless `force`. */
function governanceSigners(config: WalletConfig, signers: string[], force = false): string[] {
  const unique = [...new Set(signers)];
  if (force) return unique;
  const bad = unique.find((s) => !HASH28.test(s));
  if (bad !== undefined) throw new Error(`Governance signer ${bad} is not a payment key hash (56 lowercase hex)`);
  const members = new Set(config.members);
  const count = unique.filter((s) => members.has(s)).length;
  if (count < config.threshold) {
    throw new Error(`Governance needs ${config.threshold} distinct member signers, got ${count}`);
  }
  return unique;
}

/**
 * How to satisfy `quorumGovernanceCredential(config)` in a contracts-library
 * transaction (Settings launch/propose/apply/close, Smart Wallet
 * mint/update/close): pass `authorizer` (`manual`: nothing is wired for you)
 * and add `extraParts`, the native withdraw-0 plus one required signer per
 * signer. Each signer's wallet must sign. Unless `force`, it throws when the
 * signers hold fewer than `threshold` distinct members; `force` exists to
 * prove the ledger rejects such a transaction.
 */
export function governanceAuthorizerParts(
  config: WalletConfig,
  signers: string[],
  opts: { force?: boolean } = {},
): { authorizer: ScriptAuthorizer; extraParts: PartEntry[] } {
  const script = quorumGovernanceScript(config);
  const unique = governanceSigners(config, signers, opts.force);
  return {
    authorizer: { manual: true },
    extraParts: [
      withdrawal.native({ script, amount: 0n }),
      ...unique.map((keyHash) => guard.pubKey({ keyHash })),
    ],
  };
}

/**
 * Whether a script's stake credential is registered. Blockfrost-compatible
 * APIs can report `active: false` for a registered script with no delegated
 * stake, so prefer its latest registration event. A legacy provider without
 * the history endpoint falls back to its account response. Yaci can omit
 * the account flag too, in which case the result is unknown.
 */
export async function isStakeScriptRegistered(
  fetcher: IFetcher,
  scriptHash: string,
  networkId: number,
): Promise<boolean | undefined> {
  const rewardAddress = serializeRewardAddress(scriptHash, true, networkId === 1 ? 1 : 0);
  const path = `accounts/${rewardAddress}`;
  let data: { active?: unknown } | undefined;
  try {
    data = await fetcher.get(path);
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
  if (typeof data?.active !== "boolean") return undefined;

  let history: unknown;
  try {
    history = await fetcher.get(`${path}/registrations?count=1&order=desc`);
  } catch (error) {
    if (isNotFoundError(error)) return data.active;
    throw error;
  }
  if (Array.isArray(history)) {
    if (history.length === 0) return data.active;
    if (history[0]?.action === "registered") return true;
    if (history[0]?.action === "deregistered") return false;
  }
  throw new Error(`Unexpected registration history for ${rewardAddress}`);
}

/**
 * Build the one-time Conway `RegisterCredential` of the governance native
 * script, which its withdraw-0 needs before first use. The script witnesses
 * its own registration, so every `signers` wallet must sign (at least
 * `threshold` members); the payer funds the stake deposit. Skips the build
 * (`built: null`) when the API reports it registered, unless `force`.
 */
export async function registerGovernanceScript(
  input: SettingsInput & { config: WalletConfig; signers: string[]; force?: boolean; extraParts?: PartEntry[] },
): Promise<{ built: BuiltTx | null; script: NativeScript; credential: Credential; alreadyRegistered: boolean }> {
  const script = quorumGovernanceScript(input.config);
  const credential = quorumGovernanceCredential(input.config);
  if (!input.force) {
    const registered = await isStakeScriptRegistered(input.provider, credential.hash, networkIdOf(input.network));
    if (registered === true) return { built: null, script, credential, alreadyRegistered: true };
  }
  const signers = governanceSigners(input.config, input.signers, input.force);
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const built = await builder.build(
    [
      certificate.stakeRegistration({
        stake: { type: "SCRIPT", value: credential.hash },
        witness: { native: script },
      }),
      ...signers.map((keyHash) => guard.pubKey({ keyHash })),
      ...(input.extraParts ?? []),
    ],
    { payer: input.wallet },
  );
  return { built, script, credential, alreadyRegistered: false };
}

/**
 * Build the transaction that launches the settings instance holding the
 * wallet's `WalletConfig` (`members` are payment key hashes). Its
 * `proposeAuth`/`applyAuth` are the M-of-N governance credential, never one
 * key, and the launch itself is authorized by it: register the governance
 * script first (`registerGovernanceScript`), and have every `signers` wallet
 * sign. Returns the built, UNSIGNED transaction.
 */
export async function launchWalletConfig(
  input: SettingsInput & {
    config: WalletConfig;
    signers: string[];
    applyDelay?: number;
    force?: boolean;
    extraParts?: PartEntry[];
  },
): Promise<{
  built: BuiltTx;
  deployment: SettingsDeployment;
  governanceScript: NativeScript;
  governanceCredential: Credential;
}> {
  const governanceScript = quorumGovernanceScript(input.config);
  const governanceCredential = quorumGovernanceCredential(input.config);
  const gov = governanceAuthorizerParts(input.config, input.signers, { force: input.force });
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    auth: governanceCredential,
    applyDelay: input.applyDelay ?? 0,
  };
  const parts = launchParts({
    script: settingsScript(settingsParams(deployment)),
    seedUtxo: toMeshUtxo(seed),
    datum: { current: walletConfigToData(input.config), next: null, nextApply: null },
    applyAuth: governanceCredential,
    authorizer: gov.authorizer,
    networkId: networkIdOf(input.network),
    minUtxoLovelace: SETTINGS_MIN_LOVELACE,
  });
  const built = await builder.build([parts, gov.extraParts, input.extraParts ?? []], { payer: input.wallet });
  return { built, deployment, governanceScript, governanceCredential };
}

/**
 * Build the transaction that mints the Smart Wallet: it spends a wallet UTxO
 * as the seed, mints the wallet NFT into the wallet address and registers
 * `fee_cap` and `quorum_auth`; the payer funds both stake deposits.
 *
 * `admin` (may update and close the wallet) defaults to the `WalletConfig`'s
 * own governance credential when that is a script: pass `governance` (the
 * config and the member signers, who must all sign) to authorize it, or your
 * own `adminAuthorizer` / `extraParts`. It never falls back to the payer's
 * key for a governed config; for a single-key config it still does.
 *
 * `registerQuorumAuth` (default: unless the API reports it registered; Yaci
 * Store cannot tell, so it registers) adds `quorum_auth`'s `RegisterCredential`;
 * pass `false` when retrying after it landed. Returns the built, UNSIGNED
 * transaction.
 */
export async function launchSmartWallet(
  input: SettingsInput & {
    config: SettingsDeployment;
    admin?: Credential;
    adminAuthorizer?: ScriptAuthorizer;
    governance?: { config: WalletConfig; signers: string[]; force?: boolean };
    extraParts?: PartEntry[];
    maxFee?: number;
    walletTokenName?: string;
    registerQuorumAuth?: boolean;
  },
): Promise<{ built: BuiltTx; deployment: SmartWalletDeployment; scripts: SmartWalletScripts }> {
  const governed = input.config.auth?.kind === "script" ? input.config.auth : undefined;
  const hasExtraParts = (input.extraParts?.length ?? 0) > 0;
  if (governed && input.admin && (input.admin.kind !== governed.kind || input.admin.hash !== governed.hash)) {
    throw new Error("This WalletConfig is governed by a script credential: `admin` must match that credential");
  }
  if (governed && !input.governance && !input.adminAuthorizer && !hasExtraParts) {
    throw new Error(
      "This WalletConfig is governed by a script credential, which becomes the wallet admin: " +
        "pass `governance` (config + member signers) or `adminAuthorizer`/`extraParts` to authorize it",
    );
  }
  const gov = input.governance
    ? governanceAuthorizerParts(input.governance.config, input.governance.signers, { force: input.governance.force })
    : undefined;
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");
  const admin = input.admin ?? governed ?? { kind: "key", hash: paymentKeyHash(changeAddress) };
  const govCred = input.governance ? quorumGovernanceCredential(input.governance.config) : undefined;
  if (govCred && (admin.kind !== govCred.kind || admin.hash !== govCred.hash)) {
    throw new Error("`governance` does not match the wallet admin credential");
  }
  const deployment: SmartWalletDeployment = {
    config: input.config,
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    walletTokenName: input.walletTokenName ?? WALLET_TOKEN_NAME,
    admin,
    maxFee: input.maxFee ?? DEFAULT_MAX_FEE,
  };
  const networkId = networkIdOf(input.network);
  const scripts = smartWalletScripts(deployment, networkId);
  const authorizer =
    input.adminAuthorizer ??
    gov?.authorizer ??
    (admin.kind === "script" && hasExtraParts ? { manual: true } : undefined);
  const parts = walletMintParts({
    script: scripts.walletScript,
    walletTokenName: deployment.walletTokenName,
    seedUtxo: toMeshUtxo(seed),
    datum: walletDatum(scripts.feeCapHash),
    admin: deployment.admin,
    ...(authorizer ? { authorizer } : {}),
    registerScripts: [scripts.feeCapScript],
    networkId,
  });
  const registerQuorum =
    input.registerQuorumAuth ??
    (await isStakeScriptRegistered(input.provider, scripts.quorumAuthHash, networkId)) !== true;
  const register = registerQuorum ? [registerQuorumAuthParts(scripts.quorumAuthScript)] : [];
  const built = await builder.build([parts, register, gov?.extraParts ?? [], input.extraParts ?? []], {
    payer: input.wallet,
  });
  return { built, deployment, scripts };
}

/** The NFT-bearing wallet UTxO, or undefined if the wallet is not on chain. */
export async function findWalletUtxo(
  fetcher: IFetcher,
  scripts: SmartWalletScripts,
): Promise<UTxO | undefined> {
  const utxos = await fetchAddressUtxos(
    fetcher,
    scripts.walletAddress,
    scripts.walletHash + scripts.walletTokenName,
  );
  return utxos[0];
}

/**
 * The parts of a quorum spend of the treasury wallet (through `fee_cap`). The
 * wallet keeps its whole value and NFT; the only payout is a min-ADA output to
 * `payoutAddress`, funded by the transaction's payer. `signers` are the member
 * key hashes that will sign: fewer than `threshold` and the wallet rejects
 * the spend. Not a Cadence authorization: use `quorumAuthorizerParts`.
 */
export async function quorumSpendParts(input: {
  fetcher: IFetcher;
  deployment: SmartWalletDeployment;
  networkId: number;
  signers: string[];
  payoutAddress: string;
}): Promise<PartEntry[]> {
  const scripts = smartWalletScripts(input.deployment, input.networkId);
  const walletUtxo = await findWalletUtxo(input.fetcher, scripts);
  if (walletUtxo === undefined) throw new Error(`Smart Wallet not found at ${scripts.walletAddress}`);
  const configUtxo = await findSettingsUtxo(input.fetcher, scripts.configRef);
  if (configUtxo === undefined) {
    throw new Error(`WalletConfig settings not found at ${scripts.configRef.address}`);
  }
  return walletSpendParts({
    script: scripts.walletScript,
    walletUtxo,
    settingsUtxo: configUtxo,
    datum: walletDatum(scripts.feeCapHash),
    payoutAddress: input.payoutAddress,
    payoutAmount: [],
    changeAmount: walletUtxo.output.amount,
    signers: input.signers,
    spenderScripts: [scripts.feeCapScript],
  });
}
