import { type ChangeEvent, cloneElement, type ReactElement, useMemo, useRef, useState } from "react";
import { scheduleRisks } from "cadence-off-chain";

import { Link, useTitle } from "../app/router";
import { type Review, TxFlow } from "../components/TxFlow";
import { Badge, downloadText, Hash, Loading, Notice, useAsync } from "../components/ui";
import { WalletConnect } from "../components/WalletMenu";
import { blueprintReady, cadence, readLiveSettings } from "../lib/chain";
import { formatAmount, formatUtc, LOVELACE, shortHash } from "../lib/format";
import {
  CSV_TEMPLATE,
  type DraftRow,
  MAX_SCHEDULES,
  newRowId,
  parseUtc,
  type PresetKey,
  PRESETS,
  presetRows,
  rowsFromCsv,
  type RowError,
  toSchedules,
} from "../lib/forms";
import { useChainStatus } from "../lib/status";
import { describeError } from "../lib/tx";
import { type ConnectedWallet, useWallet } from "../lib/wallet";

const emptyRow = (beneficiary: string): DraftRow => ({
  id: newRowId(),
  beneficiary,
  amountAda: "",
  start: "",
  cliff: "",
  end: "",
  revocable: false,
});

export function CreatePage() {
  useTitle("Create a certified batch");
  const chain = useChainStatus();
  const { connected } = useWallet();
  const configured = chain.state === "ready" && chain.configured;
  const [settings, reloadSettings] = useAsync(configured ? readLiveSettings : null, String(configured));
  const [rows, setRows] = useState<DraftRow[]>([]);
  const [recoveryDays, setRecoveryDays] = useState("30");
  const [preset, setPreset] = useState<PresetKey | "csv" | "custom" | null>(null);
  const [csvErrors, setCsvErrors] = useState<string[]>([]);
  const [showErrors, setShowErrors] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const csvRequest = useRef(0);

  const myAddress = connected?.changeAddress ?? "";
  const myKey = connected?.keyHashes[0];
  const locker = myKey ? { kind: "key" as const, hash: myKey } : null;

  const checked = useMemo(
    () =>
      toSchedules(rows, {
        locker: locker ?? { kind: "key", hash: "0".repeat(56) },
        recoveryDays: Number(recoveryDays),
      }),
    [rows, recoveryDays, locker?.hash],
  );
  const risks = useMemo(
    () =>
      checked.schedules
        .map((s, i) => ({ row: i + 1, risks: scheduleRisks(s) }))
        .filter((r) => r.risks.length > 0),
    [checked.schedules],
  );
  const errorsFor = (row: number, field: RowError["field"]) => checked.errors.filter((e) => e.row === row && e.field === field);

  const applyPreset = (key: PresetKey) => {
    csvRequest.current++;
    setPreset(key);
    setCsvErrors([]);
    setShowErrors(false);
    setRows(presetRows(key, Date.now(), myAddress));
  };

  const onCsv = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const request = ++csvRequest.current;
    setRows([]);
    setPreset("csv");
    setCsvErrors([]);
    if (file.size > 256 * 1024) {
      setCsvErrors(["The file is larger than 256 KB; a batch holds at most 20 schedules."]);
      return;
    }
    try {
      const { rows: parsed, errors } = rowsFromCsv(await file.text());
      if (request !== csvRequest.current) return;
      setCsvErrors(errors);
      setShowErrors(true);
      setRows(parsed);
    } catch {
      if (request === csvRequest.current) setCsvErrors(["Could not read this CSV file."]);
    }
  };

  const update = (id: string, patch: Partial<DraftRow>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const totalLovelace = checked.schedules.reduce((sum, s) => sum + s.vesting.reduce((a, v) => a + v.total, 0n), 0n);
  const fee = settings.status === "ok" ? settings.value.params.feePerScheduleLovelace : null;
  const paused = settings.status === "ok" && settings.value.params.paused;
  const canBuild = connected !== null && locker !== null && csvErrors.length === 0 && checked.errors.length === 0 && rows.length > 0 && !paused && connected.preprod !== "wrong-network";
  const inputKey = JSON.stringify([rows, recoveryDays, connected?.id, connected?.changeAddress, myKey]);

  const build = async (wallet: ConnectedWallet): Promise<Review> => {
    if (!canBuild) throw new Error("Fix the highlighted fields first.");
    const result = await cadence(wallet.api).createCertifiedBatch(checked.schedules);
    const { built, batchId, datums, paidFeeLovelace, requiredFeeLovelace } = result;
    const receipt = built.outputs.find((o) => o.label === "receipt");
    const locked = built.outputs.filter((o) => o.label?.startsWith("schedule:")).reduce((sum, o) => sum + o.value.lovelace, 0n);
    return {
      built,
      summary: (
        <dl className="kv">
          <dt>Batch id</dt>
          <dd>
            <Hash value={batchId} head={12} tail={8} />
          </dd>
          <dt>Schedules</dt>
          <dd className="num">{datums.length}</dd>
          <dt>Locked in the vesting script</dt>
          <dd className="num strong">{formatAmount(locked, LOVELACE)}</dd>
          <dt>Certification fee to the treasury</dt>
          <dd className="num">
            {formatAmount(paidFeeLovelace, LOVELACE)}
            {paidFeeLovelace !== requiredFeeLovelace && <span className="dd-note">Raised from {formatAmount(requiredFeeLovelace, LOVELACE)} to the output minimum.</span>}
          </dd>
          <dt>Receipt with the BatchCert token</dt>
          <dd className="num">{receipt ? `${formatAmount(receipt.value.lovelace, LOVELACE)} stays in your wallet` : "—"}</dd>
          <dt>Locker{checked.schedules.some((s) => s.revoker) ? " and revoker" : ""}</dt>
          <dd className="mono">Your key {shortHash(locker!.hash, 8, 6)}</dd>
          <dt>Schedule terms</dt>
          <dd>
            <ol className="prose-list">
              {datums.map(({ base, cliffTime, revoker }, i) => (
                <li key={i}>
                  <p>{formatAmount(base.vesting[0]!.total, LOVELACE)} · {revoker ? "Revocable by your wallet" : "Irrevocable"}</p>
                  <p>Beneficiary {base.beneficiary.kind === "key" ? "payment key" : "script"} <Hash value={base.beneficiary.hash} /></p>
                  <p>Start {formatUtc(base.startTime)} · Cliff {formatUtc(cliffTime)}</p>
                  <p>End {formatUtc(base.endTime)} · Recovery {formatUtc(base.recoveryTime)}</p>
                </li>
              ))}
            </ol>
          </dd>
        </dl>
      ),
      done: (
        <p>
          Open the <Link href={`/batch/${batchId}`}>batch calendar</Link> or go to <Link href="/manage">My schedules</Link> to claim and revoke.
        </p>
      ),
    };
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <p className="eyebrow">Certified batch · Preprod</p>
          <h1>Create a certified batch</h1>
          <p className="lede">
            Lock ADA vesting schedules in one transaction. The batch_cert policy checks every schedule on chain and mints the batch's
            BatchCert token. Times are UTC.
          </p>
        </div>
      </header>

      {!blueprintReady && (
        <Notice tone="warning" title="The on-chain blueprint is not built">
          Run <code>just frontend</code> from the repository root; it builds the blueprint first.
        </Notice>
      )}
      {chain.state === "ready" && !chain.configured && (
        <Notice tone="warning" title="Preprod access is not configured">
          The live fee and transaction building need a Preprod key in <code>frontend/.env.local</code>.
        </Notice>
      )}

      <section className="panel fee-panel" aria-labelledby="fee-heading">
        <h2 id="fee-heading">Certification fee</h2>
        {settings.status === "loading" && <Loading>Reading the live Settings UTxO…</Loading>}
        {settings.status === "error" && (
          <Notice tone="danger" title="Could not read Settings" action={<button type="button" className="btn" onClick={reloadSettings}>Retry</button>}>
            {describeError(settings.error)}
          </Notice>
        )}
        {settings.status === "ok" && (
          <p>
            <strong className="num">{formatAmount(settings.value.params.feePerScheduleLovelace, LOVELACE)}</strong> per schedule, paid to the
            treasury, read live from the Settings UTxO <span className="mono">{shortHash(settings.value.ref, 8, 4)}</span>.{" "}
            {settings.value.params.paused ? <Badge tone="warning">New batches are paused</Badge> : <Badge tone="success">Accepting batches</Badge>}
            {settings.value.pending && (
              <span className="dd-note">
                A change is pending from {formatUtc(settings.value.pending.applyAfter)}: {formatAmount(settings.value.pending.params.feePerScheduleLovelace, LOVELACE)} per
                schedule. The fee checked is the one live when your transaction lands.
              </span>
            )}
          </p>
        )}
      </section>

      <section className="panel" aria-labelledby="start-heading">
        <h2 id="start-heading">Start from</h2>
        <div className="quick-demo">
          <div>
            <h3>Quick demo: 2 schedules to my wallet</h3>
            <p className="muted">
              One schedule whose cliff has already passed, so part of it is claimable now, and one revocable schedule with its cliff a
              week out. 5 ADA each, locker and revoker = your wallet. Then claim and revoke them on{" "}
              <Link href="/manage">My schedules</Link>.
            </p>
          </div>
          <button type="button" className="btn btn-primary" onClick={() => applyPreset("quick")} disabled={!connected}>
            Fill quick demo
          </button>
        </div>
        {!connected && (
          <div className="connect-inline">
            <p>Connect a Preprod wallet: it pays, signs, and is the default beneficiary.</p>
            <WalletConnect />
          </div>
        )}
        <div className="presets" role="group" aria-label="Presets">
          {PRESETS.map((p) => (
            <button key={p.key} type="button" className={`preset ${preset === p.key ? "is-active" : ""}`} aria-pressed={preset === p.key} onClick={() => applyPreset(p.key)}>
              <span className="preset-title">{p.title}</span>
              <span className="preset-detail">{p.detail}</span>
            </button>
          ))}
          <button type="button" className={`preset ${preset === "csv" ? "is-active" : ""}`} aria-pressed={preset === "csv"} onClick={() => fileInput.current?.click()}>
            <span className="preset-title">Import CSV</span>
            <span className="preset-detail">Up to {MAX_SCHEDULES} rows</span>
          </button>
          <input ref={fileInput} type="file" accept=".csv,text/csv" className="sr-only" tabIndex={-1} aria-hidden="true" onChange={onCsv} />
        </div>
        <p className="small muted">
          CSV columns: <code>beneficiary, amount_ada, start_utc, cliff_utc, end_utc, revocable, recovery_utc</code> (recovery optional).{" "}
          <button type="button" className="btn-text" onClick={() => downloadText("cadence-batch-template.csv", CSV_TEMPLATE)}>
            Download template
          </button>
        </p>
        {csvErrors.length > 0 && (
          <Notice tone="danger" title="The CSV needs fixing">
            <ul>
              {csvErrors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          </Notice>
        )}
      </section>

      <section className="panel" aria-labelledby="rows-heading">
        <div className="panel-head">
          <h2 id="rows-heading">Schedules ({rows.length})</h2>
          <div className="panel-actions">
            <button
              type="button"
              className="btn"
              disabled={rows.length >= MAX_SCHEDULES}
              onClick={() => {
                csvRequest.current++;
                setPreset("custom");
                setCsvErrors([]);
                setRows((rs) => [...rs, emptyRow(myAddress)]);
              }}
            >
              Add schedule
            </button>
          </div>
        </div>
        {rows.length === 0 ? (
          <p className="muted">Pick a preset, import a CSV, or add a schedule.</p>
        ) : (
          <ol className="draft-rows">
            {rows.map((r, i) => (
              <li key={r.id} className="draft-row">
                <fieldset>
                  <legend>Schedule {i + 1}</legend>
                  <Field label="Beneficiary address" id={`${r.id}-b`} errors={showErrors ? errorsFor(i + 1, "beneficiary") : []} wide>
                    <input
                      className="mono"
                      value={r.beneficiary}
                      onChange={(e) => update(r.id, { beneficiary: e.target.value })}
                      placeholder="addr_test1…"
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </Field>
                  <Field label="Amount (ADA)" id={`${r.id}-a`} errors={showErrors ? errorsFor(i + 1, "amountAda") : []}>
                    <input className="num" inputMode="decimal" value={r.amountAda} onChange={(e) => update(r.id, { amountAda: e.target.value })} />
                  </Field>
                  <Field label="Start (UTC)" id={`${r.id}-s`} errors={showErrors ? errorsFor(i + 1, "start") : []}>
                    <input type="datetime-local" className="num" value={r.start} onChange={(e) => update(r.id, { start: e.target.value })} />
                  </Field>
                  <Field label="Cliff (UTC)" id={`${r.id}-c`} errors={showErrors ? errorsFor(i + 1, "cliff") : []}>
                    <input type="datetime-local" className="num" value={r.cliff} onChange={(e) => update(r.id, { cliff: e.target.value })} />
                  </Field>
                  <Field label="End (UTC)" id={`${r.id}-e`} errors={showErrors ? [...errorsFor(i + 1, "end"), ...errorsFor(i + 1, "recovery")] : []}>
                    <input type="datetime-local" className="num" value={r.end} onChange={(e) => update(r.id, { end: e.target.value })} />
                  </Field>
                  <div className="field field-check">
                    <input id={`${r.id}-r`} type="checkbox" checked={r.revocable} onChange={(e) => update(r.id, { revocable: e.target.checked })} />
                    <label htmlFor={`${r.id}-r`}>Revocable by me</label>
                  </div>
                  <p className="row-foot small muted num">
                    Recovery {recoveryText(r, Number(recoveryDays))}
                    <button type="button" className="btn-text" onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}>
                      Remove
                    </button>
                  </p>
                </fieldset>
              </li>
            ))}
          </ol>
        )}
        <div className="field field-inline">
          <label htmlFor="recovery-days">Recovery window after the end (days)</label>
          <input id="recovery-days" className="num" inputMode="numeric" value={recoveryDays} onChange={(e) => setRecoveryDays(e.target.value)} />
          <p className="small muted">
            After recovery_time the locker (you) can cancel and take back anything still unclaimed, vested funds included. Before it,
            nobody but the beneficiary can touch vested funds.
          </p>
        </div>
        {checked.errors.length === 0 && risks.length > 0 && (
          <Notice tone="warning" title="Certification will accept these terms, but your beneficiaries may not">
            <ul>
              {risks.map((r) => (
                <li key={r.row}>
                  Schedule {r.row}: {r.risks.map((x) => x.message).join(" ")}
                </li>
              ))}
            </ul>
            <p>A window of 30 days or more gives people time to claim. Your batch page will show this note to anyone who opens it.</p>
          </Notice>
        )}
        {showErrors && checked.errors.filter((e) => e.row === 0).map((e) => <p key={e.message} className="field-error">{e.message}</p>)}
      </section>

      <section className="panel" aria-labelledby="review-heading">
        <h2 id="review-heading">Review and sign</h2>
        {rows.length > 0 && (
          <p className="num">
            {checked.errors.length === 0 ? (
              <>
                {checked.schedules.length} schedule{checked.schedules.length === 1 ? "" : "s"} · {formatAmount(totalLovelace, LOVELACE)} to lock
                {fee !== null && <> · certification fee {formatAmount(fee * BigInt(checked.schedules.length), LOVELACE)}</>}
              </>
            ) : (
              <span className="field-error">
                {checked.errors.length} field{checked.errors.length === 1 ? "" : "s"} to fix.{" "}
                {!showErrors && (
                  <button type="button" className="btn-text" onClick={() => setShowErrors(true)}>
                    Show them
                  </button>
                )}
              </span>
            )}
          </p>
        )}
        {connected ? (
          <TxFlow
            action="batch"
            build={() => build(connected)}
            inputKey={inputKey}
            disabled={!canBuild}
            disabledReason={
              paused
                ? "New batches are paused in Settings."
                : connected.preprod === "wrong-network"
                  ? "Switch the wallet to Preprod first."
                  : csvErrors.length > 0
                    ? "Fix the CSV and import it again."
                    : rows.length === 0
                      ? "Add at least one schedule."
                      : checked.errors.length > 0
                        ? "Fix the fields above first."
                        : undefined
            }
          />
        ) : (
          <p className="muted">Connect a wallet to build the transaction.</p>
        )}
      </section>
    </div>
  );
}

function recoveryText(r: DraftRow, days: number): string {
  if (r.recovery) {
    const ms = parseUtc(r.recovery);
    return ms === null ? "(invalid)" : formatUtc(ms);
  }
  const end = parseUtc(r.end);
  return end === null || !Number.isInteger(days) ? "—" : `${formatUtc(end + days * 86_400_000)} (end + ${days} days)`;
}

function Field({
  label,
  id,
  errors,
  wide,
  children,
}: {
  label: string;
  id: string;
  errors: RowError[];
  wide?: boolean;
  children: ReactElement<{ id?: string; "aria-invalid"?: boolean; "aria-describedby"?: string }>;
}) {
  const errorId = `${id}-err`;
  const child = cloneElement(children, {
    id,
    "aria-invalid": errors.length > 0,
    "aria-describedby": errors.length > 0 ? errorId : undefined,
  });
  return (
    <div className={`field ${wide ? "field-wide" : ""}`}>
      <label htmlFor={id}>{label}</label>
      {child}
      {errors.length > 0 && (
        <p id={errorId} className="field-error">
          {errors.map((e) => e.message).join(" ")}
        </p>
      )}
    </div>
  );
}
