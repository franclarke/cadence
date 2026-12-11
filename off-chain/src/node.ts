import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { CadenceContract } from "./cadence.js";
import {
  chainTime,
  ProtocolSettings,
  type SettingsDeployment,
  type SettingsRef,
  settingsRefFor,
} from "./settings.js";
import type { PreprodDemoRecord } from "./preprod-demo.js";
import type { SmartWalletDeployment } from "./smart-wallet.js";

// Node-only helpers: reading configuration from the environment, persisting the
// deployment, and wiring up a provider + wallet. Importing this in a browser
// bundle would pull in `node:fs` (via dotenv); frontends import the package
// root ("." → ./cadence + ./settings + ./smart-wallet), which carries the
// bundled blueprint, and build their own BrowserWallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// How this project reaches the chain. The choice is driven by the shared
// ../.env (the cardano-init connection seam) and the gitignored .env.local:
//
//   • INDEXER_URL set → a local devnet is up (e.g. Yaci DevKit). Use a
//     YaciProvider against its Blockfrost-compatible API; no API key is
//     needed, and the devnet's faucet (YACI_ADMIN_URL) can fund wallets.
//   • else DEMETER_API_KEY → Demeter's Blockfrost-compatible API.
//   • else BLOCKFROST_API_KEY → Blockfrost itself (a project id such as
//     "preprod..."), so either kind of key works.
export type ChainProvider = BlockfrostProvider | YaciProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; url: string }
  | { kind: "blockfrost"; projectId: string };

/** What reading the chain needs: no signing key. */
export type ReadOnlyEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
};

export type CadenceEnv = ReadOnlyEnv & { mnemonic: string[] };

export type EnvResult = { ok: true; env: CadenceEnv } | { ok: false; missing: string[] };
export type ReadOnlyEnvResult = { ok: true; env: ReadOnlyEnv } | { ok: false; missing: string[] };

const DEFAULT_ENV_FILES = ["../.env", ".env.local", ".env"];

/**
 * Load the chain connection from the environment, for read-only commands
 * (`status`, `lineage`). Reads the given dotenv files (the shared `../.env`
 * for CARDANO_NETWORK + the infrastructure connection details, and the
 * gitignored `.env.local` for secrets) without overriding anything already set
 * in `process.env`.
 *
 * Requires INDEXER_URL (a local devnet), or else DEMETER_API_KEY or
 * BLOCKFROST_API_KEY. CARDANO_NETWORK is optional (preview | preprod |
 * mainnet; default preprod). No MNEMONIC.
 */
export function loadReadOnlyEnv(envFiles = DEFAULT_ENV_FILES): ReadOnlyEnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = ((process.env.CARDANO_NETWORK ?? "").trim() || "preprod") as Network;
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS)) missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");
  const knownNetwork: Network = network in NETWORK_IDS ? network : "preprod";

  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else {
    const demeterKey = (process.env.DEMETER_API_KEY ?? "").trim();
    const blockfrostKey = (process.env.BLOCKFROST_API_KEY ?? "").trim();
    if (demeterKey) {
      provider = { kind: "blockfrost", url: demeterUrl(knownNetwork, demeterKey) };
    } else {
      if (!blockfrostKey) {
        missing.push("DEMETER_API_KEY or BLOCKFROST_API_KEY (or start a local devnet: INDEXER_URL)");
      }
      provider = { kind: "blockfrost", projectId: blockfrostKey };
    }
  }

  if (missing.length > 0) return { ok: false, missing };
  return { ok: true, env: { network, networkId: NETWORK_IDS[network], provider } };
}

/**
 * Load configuration for commands that submit transactions: the chain
 * connection of `loadReadOnlyEnv` plus MNEMONIC, the signing wallet.
 */
export function loadEnv(envFiles = DEFAULT_ENV_FILES): EnvResult {
  const base = loadReadOnlyEnv(envFiles);
  const mnemonicRaw = (process.env.MNEMONIC ?? "").trim();
  const missing = [...(base.ok ? [] : base.missing), ...(mnemonicRaw ? [] : ["MNEMONIC"])];
  if (!base.ok || missing.length > 0) return { ok: false, missing };
  return { ok: true, env: { ...base.env, mnemonic: mnemonicRaw.split(/\s+/) } };
}

/** Construct the chain provider described by the resolved environment. */
export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "yaci") {
    // Two-arg form wires up the faucet/topup admin API when available.
    return config.adminUrl ? new YaciProvider(config.url, config.adminUrl) : new YaciProvider(config.url);
  }
  // A URL selects Mesh's custom-endpoint mode; a project id, Blockfrost itself.
  return new BlockfrostProvider("url" in config ? config.url : config.projectId);
}

/**
 * The network to build for. A public network is known by name. A local
 * devnet is described as a `customNetwork` with its own slot clock (it
 * restarts with a new genesis): its slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and its start from
 * the latest block's time and slot.
 */
export async function resolveNetwork(
  env: Pick<ReadOnlyEnv, "network" | "provider">,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * Where the deployment is persisted, one file per network:
 * `deployments/<network>.json` (`devnet` when INDEXER_URL points at a local
 * devnet). It holds the Cadence Settings instance and, once launched, the
 * organizational Smart Wallet. It names public chain data (seed UTxOs and key
 * hashes), so committing a public network's file is safe; a reset devnet needs
 * a fresh `just settings-init`.
 */
export function deploymentFile(env: Pick<ReadOnlyEnv, "network" | "provider">): string {
  return `deployments/${env.provider.kind === "yaci" ? "devnet" : env.network}.json`;
}

export type Deployment = {
  settings: SettingsDeployment;
  smartWallet?: SmartWalletDeployment;
  /** The public Preprod installation `preprod-demo` writes (steps, tx hashes, refs). */
  preprodDemo?: PreprodDemoRecord;
};

export function loadDeployment(path: string): Deployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as Deployment;
}

export function saveDeployment(deployment: Deployment, path: string): void {
  writeDeploymentJson(path, deployment);
}

/** Keep the previous record readable if a process dies while writing a checkpoint. */
export function writeDeploymentJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flush: true });
  renameSync(temporary, path);
}

/**
 * Wire up a provider (Yaci devnet, Demeter or Blockfrost, per the environment)
 * and a mnemonic-backed MeshWallet. The wallet is initialized and ready to use.
 */
export async function createWalletFromEnv(env: CadenceEnv): Promise<{
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  // The wallet and the contracts share this one provider object on purpose:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and a submit clears that cache, so the next build sees the UTxOs
  // the last one spent as gone.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  return { wallet, provider };
}

/**
 * Wire up the provider, the wallet, the Settings instance in `deployment`, and
 * a CadenceContract bound to it. Backend convenience; a frontend constructs
 * ProtocolSettings / CadenceContract directly with its own wallet.
 */
export async function createCadenceFromEnv(options: {
  env: CadenceEnv;
  deployment: SettingsDeployment;
}): Promise<{
  contract: CadenceContract;
  settings: ProtocolSettings;
  wallet: MeshWallet;
  provider: ChainProvider;
  network: NetworkInput;
}> {
  const { env, deployment } = options;
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const settings = new ProtocolSettings({ provider, wallet, network, deployment });
  const contract = new CadenceContract({ provider, network, wallet, settings: settings.ref });
  return { contract, settings, wallet, provider, network };
}

/**
 * Read-only wiring for `status` and `lineage`: the provider, the network and
 * a CadenceContract with no wallet (its builders throw; its readers work), plus
 * the Settings NFT it is bound to.
 */
export async function createReadOnlyCadence(options: {
  env: ReadOnlyEnv;
  deployment: SettingsDeployment;
}): Promise<{
  contract: CadenceContract;
  settingsRef: SettingsRef;
  provider: ChainProvider;
  network: NetworkInput;
}> {
  const provider = createProvider(options.env.provider);
  const network = await resolveNetwork(options.env, provider);
  const settingsRef = settingsRefFor(options.deployment, options.env.networkId);
  const contract = new CadenceContract({ provider, network, settings: settingsRef });
  return { contract, settingsRef, provider, network };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). Indexers
 * return 404 for a not-yet-included tx, so errors are retried. With `address`,
 * also wait until that address lists the tx's outputs: a public indexer can
 * serve a tx before its address index catches up, and the next command would
 * see a stale wallet.
 */
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/**
 * Wait until the chain (its latest block) reaches `time` (POSIX ms), so a
 * validity range starting there is accepted.
 */
export async function waitUntil(
  provider: ChainProvider,
  time: number,
  timeoutMs = 600_000,
): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await wait(1000);
  }
}

/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op elsewhere (use a pre-funded wallet).
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
