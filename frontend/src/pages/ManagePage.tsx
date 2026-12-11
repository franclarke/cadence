import type { UTxO } from "@meshsdk/core";
import type { Credential } from "@contracts-library/meshjs";
import type { CadenceDatum } from "cadence-off-chain";
import { useState } from "react";

import { Link, useTitle } from "../app/router";
import { CredentialView } from "../components/credential";
import { Timeline } from "../components/Timeline";
import { type Review, TxFlow } from "../components/TxFlow";
import { Badge, Hash, Loading, Notice, TxLink, useAsync, useNow } from "../components/ui";
import { WalletConnect } from "../components/WalletMenu";
import { blueprintReady, cadence, chainNow } from "../lib/chain";
import { demo, repoFile } from "../lib/deployment";
import { formatAmount, formatDuration, formatUtc, refOf, shortHash } from "../lib/format";
import { credentialOfAddress } from "../lib/forms";
import { useChainStatus } from "../lib/status";
import type { TimelineRow } from "../lib/timeline";
import { describeError } from "../lib/tx";
import { quantityOf, scheduleFigures, unitOfAsset } from "../lib/vesting";
import { type ConnectedWallet, useWallet } from "../lib/wallet";

type Role = "beneficiary" | "locker" | "revoker";
type Entry = { utxo: UTxO; datum: CadenceDatum; roles: Role[] };
type Action = "claim" | "revoke" | "cancel";

const isMine = (c: Credential | null, keys: readonly string[]) => c?.kind === "key" && keys.includes(c.hash);

async function loadMine(keys: string[]): Promise<{ entries: Entry[]; now: number }> {
  const [all, now] = await Promise.all([cadence().listSchedules(), chainNow()]);
  const entries = all.flatMap(({ utxo, datum }) => {
    const roles: Role[] = [];
    if (isMine(datum.base.beneficiary, keys)) roles.push("beneficiary");
    if (isMine(datum.base.locker, keys)) roles.push("locker");
    if (isMine(datum.revoker, keys)) roles.push("revoker");
    return roles.length > 0 ? [{ utxo, datum, roles }] : [];
  });
  entries.sort((a, b) => a.datum.cliffTime - b.datum.cliffTime);
  return { entries, now };
}

export function ManagePage() {
  useTitle("My schedules");
  const chain = useChainStatus();
  const { connected } = useWallet();
  const ready = blueprintReady && chain.state === "ready" && chain.configured && connected !== null;
  const key = connected ? `${connected.id}:${connected.keyHashes.join(",")}` : "none";

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <p className="eyebrow">Claim and revoke · Preprod</p>
          <h1>My schedules</h1>
          <p className="lede">Schedules at the Cadence vesting script where your wallet's key is the beneficiary, the locker or the revoker.</p>
        </div>
      </header>

      {chain.state === "ready" && !chain.configured && (
        <Notice tone="warning" title="Preprod access is not configured">
          Set a Demeter or Blockfrost Preprod key in <code>frontend/.env.local</code> and restart <code>just frontend</code>.
        </Notice>
      )}
      {!connected && (
        <section className="panel">
          <h2>Connect a wallet</h2>
          <p>Connect Lace, Eternl or another CIP-30 wallet set to Preprod. The keys stay in the wallet; this page only asks it to sign.</p>
          <WalletConnect />
        </section>
      )}
      {connected && <WalletWarnings wallet={connected} />}
      {ready && <ManageSchedules key={key} wallet={connected} />}
    </div>
  );
}

function ManageSchedules({ wallet }: { wallet: ConnectedWallet }) {
  const [state, reload] = useAsync(() => loadMine(wallet.keyHashes), "schedules", true);
  const [confirmed, setConfirmed] = useState<Record<string, { action: Action; txHash: string }>>({});
  const [pending, setPending] = useState<Map<string, Entry>>(() => new Map());
  const current = state.status === "ok" ? state.value : state.status === "loading" || state.status === "error" ? state.previous : undefined;
  const entries = new Map(current?.entries.map((entry) => [refOf(entry.utxo.input), entry]));
  for (const [ref, entry] of pending) if (!entries.has(ref)) entries.set(ref, entry);
  for (const ref of Object.keys(confirmed)) entries.delete(ref);

  return (
    <>
      {Object.values(confirmed).map(({ action, txHash }) => (
        <Notice key={txHash} tone="success" title={`${action[0]!.toUpperCase()}${action.slice(1)} confirmed on Preprod`}>
          <TxLink hash={txHash} />
        </Notice>
      ))}
      {state.status === "loading" && <Loading>Reading the vesting script's UTxOs on Preprod…</Loading>}
      {state.status === "error" && (
        <Notice tone="danger" title="Could not read your schedules" action={<button type="button" className="btn" onClick={reload}>Retry</button>}>
          {describeError(state.error)}
        </Notice>
      )}
      {current && (
        <>
          {entries.size === 0 ? (
            <section className="panel">
              <h2>No schedules for this wallet</h2>
              <p>
                No live schedule names this wallet's key. <Link href="/create">Create the quick demo</Link> to lock two small schedules to
                yourself, then come back here to claim and revoke.
              </p>
              <button type="button" className="btn" onClick={reload}>
                Refresh
              </button>
            </section>
          ) : (
            <>
              <section className="panel" aria-labelledby="mine-cal">
                <div className="panel-head">
                  <h2 id="mine-cal">Calendar</h2>
                  <button type="button" className="btn-text" onClick={reload} disabled={state.status === "loading"}>
                    Refresh
                  </button>
                </div>
                <Timeline rows={[...entries.values()].map(rowOf)} now={current.now} />
              </section>
              <ul className="schedule-list">
                {[...entries].map(([ref, entry]) => (
                  <li key={ref}>
                    <ScheduleCard
                      entry={entry}
                      wallet={wallet}
                      chainNowAtLoad={current.now}
                      onConfirmed={(action, txHash) => {
                        setConfirmed((previous) => ({ ...previous, [ref]: { action, txHash } }));
                        reload();
                      }}
                      onPendingChange={(active) => setPending((previous) => {
                        const next = new Map(previous);
                        if (active) next.set(ref, entry);
                        else next.delete(ref);
                        return next;
                      })}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </>
  );
}

function WalletWarnings({ wallet }: { wallet: ConnectedWallet }) {
  if (wallet.preprod === "ok") return null;
  return (
    <Notice tone={wallet.preprod === "wrong-network" ? "danger" : "warning"} title={wallet.preprod === "empty" ? "Empty wallet" : "Check the wallet's network"}>
      {wallet.note}
    </Notice>
  );
}

function rowOf(e: Entry): TimelineRow {
  return {
    key: refOf(e.utxo.input),
    label: e.datum.batchId ? `Batch ${shortHash(e.datum.batchId, 6, 4)}` : "Uncertified lock",
    status: "active",
    revocable: e.datum.revoker !== null,
    start: e.datum.base.startTime,
    cliff: e.datum.cliffTime,
    end: e.datum.base.endTime,
    recovery: e.datum.base.recoveryTime,
    revokedAt: null,
    amount: e.datum.base.vesting.map((a) => formatAmount(quantityOf(e.utxo.output.amount, unitOfAsset(a)), unitOfAsset(a))).join(" + "),
  };
}

const sumOutput = (value: Record<string, bigint> | undefined, unit: string) => value?.[unit] ?? 0n;

function ScheduleCard({ entry, wallet, chainNowAtLoad, onConfirmed, onPendingChange }: {
  entry: Entry;
  wallet: ConnectedWallet;
  chainNowAtLoad: number;
  onConfirmed: (action: Action, txHash: string) => void;
  onPendingChange: (active: boolean) => void;
}) {
  const { utxo, datum, roles } = entry;
  // Estimate on the local clock, anchored at the chain's time when loaded.
  const local = useNow(1000);
  const [offset] = useState(() => chainNowAtLoad - Date.now());
  const now = local + offset;
  const [active, setActive] = useState<Action | null>(null);
  const flow = (action: Action) => ({
    onConfirmed: (hash: string) => onConfirmed(action, hash),
    onPendingChange: (pending: boolean) => {
      setActive(pending ? action : null);
      onPendingChange(pending);
    },
  });
  const blocked = (action: Action) => wallet.preprod === "wrong-network" || (active !== null && active !== action);
  const units = datum.base.vesting.map(unitOfAsset);
  const figures = scheduleFigures({ origin: datum, hops: [], current: datum, live: utxo.output.amount, now });
  const ref = refOf(utxo.input);
  const beforeCliff = now < datum.cliffTime;
  const afterRecovery = now > datum.base.recoveryTime;
  const revokerIsQuorum = datum.revoker?.kind === "script" && datum.revoker.hash === demo.scripts.quorumAuthHash;

  return (
    <article className="panel schedule-card" aria-labelledby={`h-${ref}`}>
      <header className="card-head">
        <div>
          <h2 id={`h-${ref}`} className="card-title">
            {datum.batchId ? (
              <Link href={`/batch/${datum.batchId}`}>Batch {shortHash(datum.batchId, 8, 6)}</Link>
            ) : (
              "Uncertified lock"
            )}
          </h2>
          <p className="row-meta">
            {roles.map((r) => (
              <Badge key={r} tone="info">
                You are {r}
              </Badge>
            ))}
            {datum.revoker ? <Badge tone="warning">Revocable</Badge> : <Badge>Irrevocable</Badge>}
          </p>
        </div>
        <div className="card-ref">
          <span className="muted small">UTxO</span> <TxLink hash={utxo.input.txHash} label={`${shortHash(ref, 8, 4)}`} />
        </div>
      </header>

      <dl className="kv kv-cols">
        {figures.map((f) => (
          <div key={f.unit} className="kv-group">
            <dt>Held in this UTxO</dt>
            <dd className="num">{formatAmount(quantityOf(utxo.output.amount, f.unit), f.unit)}</dd>
            <dt>Claimable now (estimate)</dt>
            <dd className="num">{formatAmount(f.vestedUnclaimed, f.unit)}</dd>
            <dt>Still locked</dt>
            <dd className="num">{formatAmount(f.locked, f.unit)}</dd>
          </div>
        ))}
        <div className="kv-group">
          <dt>Cliff</dt>
          <dd className="num">
            {formatUtc(datum.cliffTime)} {beforeCliff && <span className="muted">(in {formatDuration(datum.cliffTime - now)})</span>}
          </dd>
          <dt>End</dt>
          <dd className="num">{formatUtc(datum.base.endTime)}</dd>
          <dt>Recovery</dt>
          <dd className="num">{formatUtc(datum.base.recoveryTime)}</dd>
        </div>
        <div className="kv-group">
          <dt>Beneficiary</dt>
          <dd>
            <CredentialView value={datum.base.beneficiary} mine={wallet.keyHashes} />
          </dd>
          <dt>Locker</dt>
          <dd>
            <CredentialView value={datum.base.locker} mine={wallet.keyHashes} />
          </dd>
          <dt>Revoker</dt>
          <dd>
            <CredentialView value={datum.revoker} mine={wallet.keyHashes} />
          </dd>
        </div>
      </dl>

      <p className="recovery-note">
        <strong>Recovery time {formatUtc(datum.base.recoveryTime)}.</strong> Until then the locker and the revoker have no power over vested
        funds. After it, the locker can cancel and take back everything still unclaimed, vested funds included.
      </p>

      <div className="actions">
        {roles.includes("beneficiary") && (
          <section className="action" aria-label="Claim">
            <h3>Claim</h3>
            {beforeCliff ? (
              <p className="muted">
                Claims open at the cliff, {formatUtc(datum.cliffTime)}: <strong className="num">{formatDuration(datum.cliffTime - now)}</strong> from now.
              </p>
            ) : (
              <p className="muted">Withdraw what has vested to your wallet. What is not vested yet stays locked under the same terms.</p>
            )}
            <TxFlow
              action="claim"
              disabled={blocked("claim") || beforeCliff || figures.every((f) => f.vestedUnclaimed === 0n)}
              disabledReason={beforeCliff ? "Not before the cliff." : figures.every((f) => f.vestedUnclaimed === 0n) ? "Nothing has vested yet." : undefined}
              build={() => buildClaim(entry, wallet, units)}
              {...flow("claim")}
            />
          </section>
        )}
        {datum.revoker && (
          <section className="action" aria-label="Revoke">
            <h3>Revoke</h3>
            {now >= datum.base.endTime && active !== "revoke" ? (
              <p className="muted">The schedule has reached its end: everything has vested, so it can only be claimed.</p>
            ) : isMine(datum.revoker, wallet.keyHashes) ? (
              <RevokeAction entry={entry} wallet={wallet} disabled={blocked("revoke")} {...flow("revoke")} />
            ) : revokerIsQuorum ? (
              <p className="muted">
                The revoker is the organization's {demo.operator.threshold}-of-{demo.operator.members.length} quorum (quorum_auth). Revoking needs{" "}
                {demo.operator.threshold} member signatures in one transaction. This page connects a single wallet and does not collect
                co-signatures, so the quorum runs it outside the browser, as the{" "}
                <a href={repoFile("docs/PREPROD.md")} target="_blank" rel="noopener noreferrer">
                  Preprod demo
                </a>{" "}
                did.
              </p>
            ) : (
              <p className="muted">Only the revoker credential can revoke this schedule; it is not a key of this wallet.</p>
            )}
          </section>
        )}
        {roles.includes("locker") && afterRecovery && (
          <section className="action" aria-label="Cancel after recovery">
            <h3>Cancel (after recovery)</h3>
            <p className="muted">The recovery time has passed: the locker can take back everything left in this schedule.</p>
            <TxFlow action="cancel" build={() => buildCancel(entry, wallet, units)} disabled={blocked("cancel")} {...flow("cancel")} />
          </section>
        )}
      </div>
    </article>
  );
}

async function buildClaim(entry: Entry, wallet: ConnectedWallet, units: string[]): Promise<Review> {
  const { built, validFrom } = await cadence(wallet.api).claimSchedule(entry.utxo);
  const kept = built.outputs.find((o) => o.label === "continuation")?.value;
  return {
    built,
    summary: (
      <dl className="kv">
        {units.map((u) => {
          const held = quantityOf(entry.utxo.output.amount, u);
          const stays = sumOutput(kept, u);
          return (
            <div key={u} className="kv-group">
              <dt>Released from vesting before fees</dt>
              <dd className="num strong">{formatAmount(held > stays ? held - stays : 0n, u)}</dd>
              <dt>Stays locked</dt>
              <dd className="num">{kept ? `${formatAmount(stays, u)} (same address and terms)` : "Nothing; the schedule ends"}</dd>
              {stays > held && <dd className="dd-note">The wallet adds {formatAmount(stays - held, u)} to meet the output minimum.</dd>}
            </div>
          );
        })}
        <dt>Claim time (validity start)</dt>
        <dd className="num">{formatUtc(validFrom, { seconds: true })}</dd>
      </dl>
    ),
  };
}

async function buildCancel(entry: Entry, wallet: ConnectedWallet, units: string[]): Promise<Review> {
  const { built } = await cadence(wallet.api).cancelSchedule(entry.utxo);
  return {
    built,
    summary: (
      <p>
        Recover {units.map((u) => formatAmount(quantityOf(entry.utxo.output.amount, u), u)).join(" + ")} to your wallet. The schedule
        ends.
      </p>
    ),
  };
}

function RevokeAction({ entry, wallet, disabled, onConfirmed, onPendingChange }: {
  entry: Entry;
  wallet: ConnectedWallet;
  disabled: boolean;
  onConfirmed: (txHash: string) => void;
  onPendingChange: (active: boolean) => void;
}) {
  const [refund, setRefund] = useState(wallet.changeAddress);
  const valid = credentialOfAddress(refund) !== null;
  const units = entry.datum.base.vesting.map(unitOfAsset);
  const build = async (): Promise<Review> => {
    if (!valid) throw new Error("Enter a Preprod refund address (addr_test1…).");
    const refundAddress = refund.trim();
    const [{ built, upperNow, frozenVesting }, clockOffset] = await Promise.all([
      cadence(wallet.api).revokeSchedule(entry.utxo, { refundAddress }),
      chainNow().then((tip) => tip - Date.now()),
    ]);
    const frozen = built.outputs.find((o) => o.label === "frozen");
    const refundOut = built.outputs.find((o) => o.label === "refund");
    return {
      built,
      expiresAt: upperNow,
      clockOffset,
      summary: (
        <>
          <dl className="kv">
            {units.map((u) => (
              <div key={u} className="kv-group">
                <dt>Held for the beneficiary (frozen output)</dt>
                <dd className="num strong">{formatAmount(sumOutput(frozen?.value, u), u)}</dd>
                <dt>Sent to the refund address</dt>
                <dd className="num strong">{formatAmount(sumOutput(refundOut?.value, u), u)}</dd>
              </div>
            ))}
            <dt>Refund address</dt>
            <dd>
              <Hash value={refundAddress} head={14} tail={8} />
            </dd>
            <dt>Revocation time (upper bound)</dt>
            <dd className="num">{formatUtc(upperNow, { seconds: true })}</dd>
          </dl>
          <p className="small">
            {frozenVesting.length > 0
              ? `The vested share stays in one frozen output at the same script address: irrevocable, same beneficiary, locker, cliff and recovery time (${formatUtc(entry.datum.base.recoveryTime)}), claimable by the beneficiary at any time from the cliff.`
              : "Nothing has vested yet (the revocation time is before the cliff), so the whole balance returns and no frozen output is created."}{" "}
            Vesting is measured at the transaction's upper bound. The ADA shown includes any adjustment required by the ledger's output minimum.
          </p>
        </>
      ),
    };
  };
  return (
    <>
      <p className="muted">Stop future vesting. The beneficiary keeps everything already vested; only the unvested part comes back.</p>
      <div className="field">
        <label htmlFor={`refund-${refOf(entry.utxo.input)}`}>Refund address for the unvested part</label>
        <input
          id={`refund-${refOf(entry.utxo.input)}`}
          className="mono"
          value={refund}
          onChange={(e) => setRefund(e.target.value)}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={!valid}
        />
        {!valid && <p className="field-error">Enter a Preprod address (addr_test1…).</p>}
      </div>
      <TxFlow action="revoke" build={build} inputKey={refund.trim()} disabled={!valid || disabled} onConfirmed={onConfirmed} onPendingChange={onPendingChange} />
    </>
  );
}
