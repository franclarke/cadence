import { useEffect, useId, useRef, useState } from "react";

import { lovelaceToAda, shortHash } from "../lib/format";
import { useWallet } from "../lib/wallet";
import { Hash } from "./ui";

/** The installed CIP-30 wallets as buttons; Lace and Eternl first. */
export function WalletConnect({ onPicked }: { onPicked?: () => void }) {
  const { installed, connect, state } = useWallet();
  const order = (id: string) => (id === "lace" ? 0 : id === "eternl" ? 1 : 2);
  const wallets = [...installed].sort((a, b) => order(a.id) - order(b.id));
  if (wallets.length === 0) {
    return (
      <p className="muted">
        No CIP-30 wallet found in this browser. Install{" "}
        <a href="https://www.lace.io/" target="_blank" rel="noopener noreferrer">
          Lace
        </a>{" "}
        or{" "}
        <a href="https://eternl.io/" target="_blank" rel="noopener noreferrer">
          Eternl
        </a>
        , switch it to Preprod, then reload this page.
      </p>
    );
  }
  return (
    <div className="wallet-list">
      {wallets.map((w) => (
        <button
          key={w.id}
          type="button"
          className="btn"
          disabled={state.status === "connecting"}
          onClick={async () => {
            if (await connect(w.id)) onPicked?.();
          }}
        >
          {state.status === "connecting" && state.id === w.id ? `Connecting ${w.name}…` : w.name}
        </button>
      ))}
      {state.status === "error" && (
        <p className="field-error" role="alert">
          {state.message}
        </p>
      )}
    </div>
  );
}

/** The header's wallet button and its panel. */
export function WalletMenu() {
  const { connected, disconnect, refresh, state } = useWallet();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    };
    const onClick = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onClick);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onClick);
    };
  }, [open]);

  const label = connected
    ? `${connected.name} · ${lovelaceToAda(connected.lovelace)} tADA`
    : state.status === "connecting"
      ? "Connecting…"
      : "Connect wallet";

  return (
    <div className="wallet-menu" ref={root}>
      <button
        ref={button}
        type="button"
        className={`btn ${connected ? "btn-wallet" : "btn-primary"}`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
      >
        {connected && connected.preprod !== "ok" && <span className="dot-warn" aria-hidden="true" />}
        <span className="num">{label}</span>
      </button>
      <div id={panelId} className="wallet-panel" role="group" aria-label="Wallet" hidden={!open}>
        {connected ? (
          <>
            <p className="wallet-panel-title">{connected.name} on Preprod</p>
            <dl className="kv kv-stack">
              <dt>Change address</dt>
              <dd>
                <Hash value={connected.changeAddress} head={14} tail={8} />
              </dd>
              <dt>Balance</dt>
              <dd className="num">
                {lovelaceToAda(connected.lovelace)} tADA in {connected.utxoCount} UTxO{connected.utxoCount === 1 ? "" : "s"}
              </dd>
              <dt>Payment keys</dt>
              <dd className="mono">{connected.keyHashes.map((k) => shortHash(k, 6, 4)).join(", ")}</dd>
            </dl>
            {connected.note && (
              <p className={connected.preprod === "wrong-network" ? "field-error" : "muted small"} role="status">
                {connected.note}
              </p>
            )}
            {connected.preprod === "empty" && (
              <p className="small">
                <a href="https://docs.cardano.org/cardano-testnets/tools/faucet" target="_blank" rel="noopener noreferrer">
                  Preprod faucet
                </a>
              </p>
            )}
            <div className="btn-row">
              <button type="button" className="btn" onClick={refresh}>
                Refresh
              </button>
              <button
                type="button"
                className="btn-text"
                onClick={() => {
                  disconnect();
                  setOpen(false);
                  button.current?.focus();
                }}
              >
                Disconnect
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="wallet-panel-title">Connect a Preprod wallet</p>
            <p className="muted small">The wallet keeps its keys. Cadence reads and submits through Preprod and asks the wallet only to sign.</p>
            <WalletConnect onPicked={() => setOpen(false)} />
          </>
        )}
      </div>
    </div>
  );
}
