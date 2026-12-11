import { BrowserWallet, deserializeAddress, type TxWallet, type Wallet } from "@meshsdk/core";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";

import { NETWORK_ID } from "./chain";
import { assertRefsOnPreprod, describeError, WrongNetworkError } from "./tx";

// One CIP-30 wallet (Lace, Eternl or any other injected one), connected with
// Mesh's BrowserWallet. The app never sees a seed phrase: the extension
// keeps the keys and signs. Builders get the wallet's raw CIP-30 api, so
// Mesh can also ask it for collateral.

export type PreprodCheck = "ok" | "empty" | "wrong-network" | "unchecked";

export type ConnectedWallet = {
  id: string;
  name: string;
  wallet: BrowserWallet;
  /** The raw CIP-30 api, as the transaction builder takes it. */
  api: TxWallet;
  changeAddress: string;
  /** Payment key hashes of the wallet's change and used addresses. */
  keyHashes: string[];
  lovelace: bigint;
  utxoCount: number;
  preprod: PreprodCheck;
  note?: string;
};

type State =
  | { status: "disconnected" }
  | { status: "connecting"; id: string }
  | { status: "connected"; wallet: ConnectedWallet }
  | { status: "error"; message: string };

type WalletContextValue = {
  state: State;
  installed: Wallet[];
  /** Resolves true once connected; errors land in `state`. */
  connect(id: string): Promise<boolean>;
  disconnect(): void;
  refresh(): Promise<void>;
  connected: ConnectedWallet | null;
};

const WalletContext = createContext<WalletContextValue | null>(null);
const STORAGE_KEY = "cadence.wallet";

function paymentKeyHashes(addresses: string[]): string[] {
  const hashes = new Set<string>();
  for (const address of addresses) {
    try {
      const { pubKeyHash } = deserializeAddress(address);
      if (pubKeyHash) hashes.add(pubKeyHash);
    } catch {
      // A script or malformed address carries no payment key.
    }
  }
  return [...hashes];
}

async function inspect(id: string, wallet: BrowserWallet): Promise<ConnectedWallet> {
  const networkId = await wallet.getNetworkId();
  if (networkId !== NETWORK_ID) {
    throw new WrongNetworkError("The wallet is on mainnet. Switch it to the Preprod testnet and connect again.");
  }
  const [changeAddress, used, utxos] = await Promise.all([
    wallet.getChangeAddress(),
    wallet.getUsedAddresses().catch(() => [] as string[]),
    wallet.getUtxos(),
  ]);
  const lovelace = utxos.reduce(
    (sum, u) => sum + u.output.amount.reduce((s, a) => (a.unit === "lovelace" ? s + BigInt(a.quantity) : s), 0n),
    0n,
  );
  let preprod: PreprodCheck = "ok";
  let note: string | undefined;
  if (utxos.length === 0) {
    preprod = "empty";
    note = "This wallet holds no UTxOs. Fund it with tADA from the Preprod faucet to sign transactions.";
  } else {
    try {
      await assertRefsOnPreprod(utxos.slice(0, 3).map((u) => u.input));
    } catch (error) {
      if (error instanceof WrongNetworkError) {
        preprod = "wrong-network";
        note = "These UTxOs are not on Preprod. The wallet is probably set to Preview: switch it to Preprod and reconnect.";
      } else {
        preprod = "unchecked";
        note = `Could not check the wallet's UTxOs on Preprod yet: ${describeError(error)}`;
      }
    }
  }
  const name = window.cardano?.[id]?.name ?? id;
  return {
    id,
    name,
    wallet,
    api: wallet._walletInstance,
    changeAddress,
    keyHashes: paymentKeyHashes([changeAddress, ...used]),
    lovelace,
    utxoCount: utxos.length,
    preprod,
    ...(note ? { note } : {}),
  };
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ status: "disconnected" });
  const [installed, setInstalled] = useState<Wallet[]>([]);

  useEffect(() => {
    // Extensions inject window.cardano shortly after load.
    const read = () => setInstalled(BrowserWallet.getInstalledWallets());
    read();
    const timer = window.setTimeout(read, 800);
    return () => window.clearTimeout(timer);
  }, []);

  const connect = useCallback(async (id: string) => {
    setState({ status: "connecting", id });
    try {
      const wallet = await BrowserWallet.enable(id);
      const connected = await inspect(id, wallet);
      window.localStorage.setItem(STORAGE_KEY, id);
      setState({ status: "connected", wallet: connected });
      return true;
    } catch (error) {
      setState({ status: "error", message: describeError(error) });
      return false;
    }
  }, []);

  const disconnect = useCallback(() => {
    window.localStorage.removeItem(STORAGE_KEY);
    setState({ status: "disconnected" });
  }, []);

  const refresh = useCallback(async () => {
    if (state.status !== "connected") return;
    try {
      setState({ status: "connected", wallet: await inspect(state.wallet.id, state.wallet.wallet) });
    } catch (error) {
      setState({ status: "error", message: describeError(error) });
    }
  }, [state]);

  // Reconnect silently only when the extension already trusts this site.
  useEffect(() => {
    const id = window.localStorage.getItem(STORAGE_KEY);
    if (!id) return;
    const timer = window.setTimeout(async () => {
      try {
        // CIP-30 `isEnabled`, which Mesh's typing of window.cardano leaves out.
        const injected = window.cardano?.[id] as { isEnabled?: () => Promise<boolean> } | undefined;
        const enabled = await injected?.isEnabled?.();
        if (enabled) await connect(id);
      } catch {
        // Ignore: the user can connect by hand.
      }
    }, 600);
    return () => window.clearTimeout(timer);
  }, [connect]);

  const value = useMemo<WalletContextValue>(
    () => ({
      state,
      installed,
      connect,
      disconnect,
      refresh,
      connected: state.status === "connected" ? state.wallet : null,
    }),
    [state, installed, connect, disconnect, refresh],
  );
  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletContextValue {
  const value = useContext(WalletContext);
  if (!value) throw new Error("useWallet outside WalletProvider");
  return value;
}
