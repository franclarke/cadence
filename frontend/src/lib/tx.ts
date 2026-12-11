import type { BuiltTx } from "@meshsdk/core";

import { chainNow, provider } from "./chain";
import { isNotFoundError } from "cadence-off-chain";

// Signing and submission. Before a wallet is asked to sign, every input the
// transaction spends (collateral included) is looked up on Preprod through
// the app's provider: CIP-30 reports one network id for every testnet, so a
// wallet set to Preview would otherwise only fail at submission.

type TxOutRow = { output_index: number; consumed_by_tx?: string | null };

export class WrongNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WrongNetworkError";
  }
}

/** Throws unless every `txHash#index` exists on Preprod and is unspent. */
export async function assertRefsOnPreprod(refs: readonly { txHash: string; outputIndex: number }[]): Promise<void> {
  const byTx = new Map<string, number[]>();
  for (const r of refs) byTx.set(r.txHash, [...(byTx.get(r.txHash) ?? []), r.outputIndex]);
  for (const [txHash, indexes] of byTx) {
    let rows: { outputs: TxOutRow[] };
    try {
      rows = await provider.get(`txs/${txHash}/utxos`);
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new WrongNetworkError(
          `Your wallet spends ${txHash.slice(0, 10)}…, which does not exist on Preprod. ` +
            "The wallet is probably set to Preview or another testnet: switch it to Preprod and reconnect.",
        );
      }
      throw error;
    }
    for (const index of indexes) {
      const out = rows.outputs?.find((o) => o.output_index === index);
      if (!out) throw new WrongNetworkError(`Output ${txHash.slice(0, 10)}…#${index} does not exist on Preprod.`);
      if (typeof out.consumed_by_tx === "string") {
        throw new Error(
          `Output ${txHash.slice(0, 10)}…#${index} was already spent on Preprod. Wait a moment for your wallet to sync, then rebuild.`,
        );
      }
    }
  }
}

/** Check the inputs before requesting the wallet's signature. */
export async function signOnPreprod(built: BuiltTx, beforeSign: () => void): Promise<void> {
  const refs = [...built.inputs, ...(built.collateral?.inputs ?? [])];
  await assertRefsOnPreprod(refs);
  beforeSign();
  await built.sign({ partial: false });
}

export async function expiredAndUnconfirmed(txHash: string, expiresAt: number): Promise<boolean> {
  const tip = await chainNow().catch(() => undefined);
  if (tip === undefined || tip < expiresAt) return false;
  try {
    await provider.get(`txs/${txHash}`);
  } catch (error) {
    return isNotFoundError(error);
  }
  return false;
}

const CIP30_SIGN: Record<number, string> = {
  1: "The wallet could not produce a signature it was asked for (ProofGeneration).",
  2: "You declined the signature in your wallet. Nothing was submitted.",
};
const CIP30_API: Record<number, string> = {
  [-1]: "The wallet rejected the request as invalid.",
  [-2]: "The wallet reported an internal error. Unlock it and try again.",
  [-3]: "The wallet refused access. Allow this site in the wallet and reconnect.",
  [-4]: "The wallet's account changed. Reconnect the wallet.",
};

/** A sentence for any error a build, a wallet or the provider throws. */
export function describeError(error: unknown): string {
  if (error instanceof WrongNetworkError) return error.message;
  // CIP-30 errors are plain objects { code, info }: TxSignError codes are
  // positive, APIError codes negative.
  const e = error as { code?: unknown; info?: unknown } | null;
  if (e && typeof e === "object" && typeof e.code === "number" && typeof e.info === "string") {
    return CIP30_SIGN[e.code] ?? CIP30_API[e.code] ?? `Wallet error ${e.code}: ${e.info}`;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error);
  if (/status code 503|not configured/i.test(message)) {
    return "Preprod access is not configured on this server. Set a key in frontend/.env.local and restart `just frontend`.";
  }
  if (/status code 429/.test(message)) return "The Preprod provider is rate-limiting requests. Wait a few seconds and retry.";
  if (/INSUFFICIENT_FUNDS|insufficient/i.test(message)) {
    return `Not enough tADA in the wallet for this transaction. Fund it from the Preprod faucet. (${message})`;
  }
  if (/INSUFFICIENT_COLLATERAL|collateral/i.test(message)) {
    return `The wallet has no usable collateral. Add a pure-ADA UTxO of at least 5 tADA (or set collateral in the wallet). (${message})`;
  }
  if (/user declined|user rejected|canceled|cancelled/i.test(message)) return CIP30_SIGN[2]!;
  return message || "Unknown error";
}
