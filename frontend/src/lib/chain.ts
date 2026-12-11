import { BlockfrostProvider, TxBuilder, type TxWallet } from "@meshsdk/core";
import {
  CadenceContract,
  chainTime,
  decodeSettings,
  findSettingsUtxo,
  hasBundledBlueprint,
  quorumAuthHash,
  settingsRefFor,
  walletConfigRef,
  decodeWalletConfig,
  type CadenceParams,
} from "cadence-off-chain";

import { demo, deployment } from "./deployment";

// Every chain read, evaluation input and submission goes to Preprod through
// the same-origin proxy the dev/preview server mounts (server/). The wallet
// only supplies UTxOs, an address and signatures; it never picks the network
// the app reads or submits to.

export const NETWORK = "preprod" as const;
export const NETWORK_ID = 0 as const;
export const PROXY_BASE = "/api/preprod/";

export const provider = new BlockfrostProvider(PROXY_BASE);

/** Slot <-> time on Preprod, for validity bounds read from the indexer. */
export const clock = new TxBuilder({ network: NETWORK });
export const slotToTime = (slot: number) => clock.timeAt(slot);

export const settingsRef = settingsRefFor(deployment.settings, NETWORK_ID);
export const walletSettingsRef = walletConfigRef(demo.walletConfig.deployment, NETWORK_ID);

export const blueprintReady = hasBundledBlueprint();

/** A contract over the proxy; with `wallet`, its builders pay from and sign with it. */
let readOnly: CadenceContract | undefined;

export function cadence(wallet?: TxWallet): CadenceContract {
  if (!wallet) return (readOnly ??= new CadenceContract({ provider, network: NETWORK, settings: settingsRef }));
  return new CadenceContract({ provider, network: NETWORK, settings: settingsRef, wallet });
}

export type ProxyStatus = { configured: boolean; provider: "demeter" | "blockfrost" | null; reason?: string };

/** Whether the server has a Preprod key. A static host without the proxy reads as not configured. */
export async function fetchProxyStatus(): Promise<ProxyStatus> {
  try {
    const res = await fetch("/api/cadence/status", { headers: { accept: "application/json" } });
    if (!res.ok) return { configured: false, provider: null, reason: `status endpoint answered ${res.status}` };
    const body = (await res.json()) as ProxyStatus;
    return { configured: body.configured === true, provider: body.provider ?? null, ...(body.reason ? { reason: body.reason } : {}) };
  } catch {
    return { configured: false, provider: null, reason: "no Cadence server is running behind this page" };
  }
}

/** Preprod's latest block time (POSIX ms). */
export const chainNow = () => chainTime(provider);

export type ScriptCheck = { name: string; derived: string; recorded: string; ok: boolean };

/**
 * The script hashes this build derives from the bundled blueprint and the
 * recorded Settings instance, against the deployment record. A mismatch means
 * the blueprint was rebuilt differently from what is deployed.
 */
export function scriptChecks(): ScriptCheck[] {
  const { scripts } = cadence();
  const r = demo.scripts;
  const row = (name: string, derived: string, recorded: string | undefined) => ({
    name,
    derived,
    recorded: recorded ?? "",
    ok: derived === recorded,
  });
  return [
    row("cadence_vesting (spend)", scripts.vestingHash, r.vestingHash),
    row("cadence_vesting address", scripts.vestingAddress, r.vestingAddress),
    row("batch_cert (mint policy)", scripts.certPolicyId, r.certPolicyId),
    row("Cadence Settings NFT policy", settingsRef.policyId, r.settingsPolicyId),
    row("Cadence Settings address", settingsRef.address, r.settingsAddress),
    row("quorum_auth (withdraw-0)", quorumAuthHash(walletSettingsRef), r.quorumAuthHash),
    row("WalletConfig Settings policy", walletSettingsRef.policyId, r.walletConfigPolicyId),
  ];
}

export type LiveSettings = {
  ref: string;
  params: CadenceParams;
  pending: { params: CadenceParams; applyAfter: number } | null;
};

/** The live Cadence Settings UTxO, found by its NFT, and its decoded value. */
export async function readLiveSettings(): Promise<LiveSettings> {
  const utxo = await findSettingsUtxo(provider, settingsRef);
  if (!utxo?.output.plutusData) throw new Error("The Cadence Settings UTxO was not found on Preprod");
  const { state } = decodeSettings(utxo.output.plutusData, NETWORK_ID);
  return { ref: `${utxo.input.txHash}#${utxo.input.outputIndex}`, params: state.params, pending: state.pending };
}

/** The live WalletConfig (2-of-3 quorum rules) the quorum_auth credential reads. */
export async function readLiveWalletConfig(): Promise<{ ref: string; members: string[]; threshold: number }> {
  const utxo = await findSettingsUtxo(provider, walletSettingsRef);
  if (!utxo?.output.plutusData) throw new Error("The WalletConfig Settings UTxO was not found on Preprod");
  const config = decodeWalletConfig(utxo.output.plutusData);
  return { ref: `${utxo.input.txHash}#${utxo.input.outputIndex}`, members: config.members, threshold: config.threshold };
}
