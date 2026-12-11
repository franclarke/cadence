import { type FormEvent, useMemo, useState } from "react";

import { CredentialView } from "../components/credential";
import { statusLabel } from "../components/status";
import { Timeline } from "../components/Timeline";
import { Badge, downloadText, ExternalLink, Hash, Loading, Notice, TxLink, useAsync } from "../components/ui";
import { Link, navigate, useTitle } from "../app/router";
import { BATCH_ID, loadBatch, type BatchView, type ScheduleView } from "../lib/batch";
import { blueprintReady, cadence, readLiveSettings, scriptChecks, settingsRef, type LiveSettings } from "../lib/chain";
import { addressUrl, DEMO_BATCH_ID, demo, demoLabels, repoFile, tokenUrl } from "../lib/deployment";
import { formatAmount, formatQuantity, formatUtc, formatUtcDate, LOVELACE, shortHash, unitLabel } from "../lib/format";
import { useChainStatus } from "../lib/status";
import type { TimelineRow } from "../lib/timeline";
import { describeError } from "../lib/tx";
import { type CsvSchedule, unitOfAsset, unlockCsv, type UnitFigures } from "../lib/vesting";
import { useWallet } from "../lib/wallet";

type Verified = { batch: BatchView; settings: LiveSettings; scriptsOk: boolean };

async function verify(batchId: string): Promise<Verified> {
  // Lineage and Settings are both read live; neither is taken from the record.
  const [batch, settings] = await Promise.all([loadBatch(batchId), readLiveSettings()]);
  const checks = scriptChecks();
  const scriptsOk = checks.filter((c) => /cadence_vesting|batch_cert|Cadence Settings/.test(c.name)).every((c) => c.ok);
  return { batch, settings, scriptsOk };
}

function amountText(datum: ScheduleView["datum"]): string {
  return datum.base.vesting.map((a) => formatAmount(a.total, unitOfAsset(a))).join(" + ");
}

function rowsOf(batch: BatchView): TimelineRow[] {
  return batch.schedules.map((s) => ({
    key: s.ref,
    label: s.label,
    status: s.status,
    revocable: s.revocable,
    start: s.datum.base.startTime,
    cliff: s.datum.cliffTime,
    end: s.datum.base.endTime,
    recovery: s.datum.base.recoveryTime,
    revokedAt: s.revokedAt,
    amount: amountText(s.datum),
  }));
}

/** The demo as recorded in deployments/preprod.json, for display only when Preprod cannot be read. */
function recordedRows(): TimelineRow[] {
  return demo.batch.schedules.map((s) => ({
    key: s.ref,
    label: s.label,
    status: "recorded",
    revocable: s.revoker !== null,
    start: s.startTime,
    cliff: s.cliffTime,
    end: s.endTime,
    recovery: s.recoveryTime,
    revokedAt: s.ref === demo.revoke.scheduleRef ? demo.revoke.upperNow : null,
    amount: s.vesting.map((v) => formatAmount(BigInt(v.total), v.unit)).join(" + "),
  }));
}

export function BatchPage({ batchId, isDefault }: { batchId: string; isDefault: boolean }) {
  useTitle(isDefault ? "Unlock calendar" : `Batch ${shortHash(batchId)}`);
  const chain = useChainStatus();
  const valid = BATCH_ID.test(batchId);
  const canVerify = valid && blueprintReady && chain.state === "ready" && chain.configured;
  const [state, reload] = useAsync(canVerify ? () => verify(batchId) : null, `${batchId}:${canVerify}`);
  const isDemo = batchId === DEMO_BATCH_ID;

  return (
    <div className="page">
      {isDefault && <Intro />}
      <header className="page-head">
        <div>
          <p className="eyebrow">{isDemo ? "Unlock calendar · Preprod demo batch" : "Unlock calendar · Preprod"}</p>
          {isDefault ? (
            <h2 className="page-title">Live example: batch {shortHash(batchId, 8, 8)}</h2>
          ) : (
            <h1>Batch {shortHash(batchId, 8, 8)}</h1>
          )}
          <div className="head-meta">
            <Hash value={batchId} head={16} tail={12} />
            <CertificationBadge state={state} canVerify={canVerify} />
          </div>
        </div>
        <LookupForm current={batchId} />
      </header>

      {!valid && (
        <Notice tone="danger" title="Not a batch id">
          A batch id is the 64-character hex name of its BatchCert token. Check the link, or look one up above.
        </Notice>
      )}
      {valid && !blueprintReady && (
        <Notice tone="warning" title="The on-chain blueprint is not built">
          This build has no validators, so it cannot derive the script hashes to verify against. Run <code>just frontend</code> from
          the repository root, which builds the blueprint first.
        </Notice>
      )}
      {valid && blueprintReady && chain.state === "checking" && <Loading>Checking Preprod access…</Loading>}
      {valid && blueprintReady && chain.state === "ready" && !chain.configured && (
        <Unconfigured isDemo={isDemo} reason={chain.reason} />
      )}
      {canVerify && state.status === "loading" && (
        <Loading>Verifying the BatchCert lineage and the live Settings on Preprod…</Loading>
      )}
      {canVerify && state.status === "error" && <LoadError error={state.error} onRetry={reload} />}
      {canVerify && state.status === "ok" && <BatchBody verified={state.value} onRefresh={reload} />}
    </div>
  );
}

function Intro() {
  return (
    <section className="intro" aria-labelledby="intro-heading">
      <div className="intro-copy">
        <p className="eyebrow">Cadence · token vesting on Cardano</p>
        <h1 id="intro-heading">Token vesting anyone can check</h1>
        <p className="lede">
          Lock tokens for your team, investors and contributors, with a cliff if you want one. Stop a contributor's schedule when
          they leave without touching what they already earned. Every batch gets an on-chain certificate and a public calendar,
          so anyone can verify the allocation instead of trusting a slide.
        </p>
        <div className="intro-actions">
          <Link href="/create" className="btn btn-primary">
            Create a certified batch
          </Link>
          <Link href="/pricing" className="btn">
            Pricing
          </Link>
          <a href="#calendar-heading" className="btn-text">
            See a live batch below
          </a>
        </div>
      </div>
      <ol className="intro-steps">
        <li>
          <p>
            <strong>Set the terms.</strong> Start, cliff, end, and whether you can revoke. Fill a form or upload a CSV of up to 20
          schedules.
          </p>
        </li>
        <li>
          <p>
            <strong>Lock and certify.</strong> One transaction locks every schedule. The batch_cert policy checks each one on-chain and
          mints the batch's certificate.
          </p>
        </li>
        <li>
          <p>
            <strong>Share the calendar.</strong> Anyone with the batch link sees what's locked, vested, claimed and revoked, rebuilt
          from the chain.
          </p>
        </li>
      </ol>
    </section>
  );
}

function CertificationBadge({ state, canVerify }: { state: ReturnType<typeof useAsync<Verified>>[0]; canVerify: boolean }) {
  if (!canVerify) return <Badge>Not verified</Badge>;
  if (state.status !== "ok") return <Badge>{state.status === "error" ? "Not verified" : "Verifying…"}</Badge>;
  const { batch, scriptsOk } = state.value;
  if (!batch.certified || !scriptsOk) return <Badge tone="danger">Not certified</Badge>;
  if (batch.schedules.some((schedule) => !schedule.certified)) return <Badge tone="warning">Incomplete lineage</Badge>;
  return <Badge tone="success">Certified on Preprod</Badge>;
}

function LookupForm({ current }: { current: string }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const id = value.trim().toLowerCase();
    if (!BATCH_ID.test(id)) return setError("Enter the 64-character hex batch id.");
    setError(null);
    if (id !== current) navigate(`/batch/${id}`);
  };
  return (
    <form className="lookup" onSubmit={submit} noValidate>
      <label htmlFor="lookup-id">Look up a batch</label>
      <div className="lookup-row">
        <input
          id="lookup-id"
          className="mono"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="batch id (64 hex)"
          spellCheck={false}
          autoComplete="off"
          aria-invalid={error !== null}
          aria-describedby={error ? "lookup-error" : undefined}
        />
        <button type="submit" className="btn">
          Open
        </button>
      </div>
      {error && (
        <p id="lookup-error" className="field-error">
          {error}
        </p>
      )}
    </form>
  );
}

function Unconfigured({ isDemo, reason }: { isDemo: boolean; reason: string | undefined }) {
  const now = Date.now();
  return (
    <>
      <Notice tone="warning" title="Preprod access is not configured, so nothing here is verified">
        <p>
          The server has no Demeter or Blockfrost key{reason ? ` (${reason})` : ""}. Copy <code>frontend/.env.example</code> to{" "}
          <code>frontend/.env.local</code>, set a Preprod key and restart <code>just frontend</code>.
        </p>
        {isDemo && <p>Below is the demo batch as recorded in the deployment file, without certification, balances or claims.</p>}
      </Notice>
      {isDemo && (
        <section className="panel" aria-labelledby="recorded-heading">
          <h2 id="recorded-heading">Recorded schedules (not verified)</h2>
          <Timeline rows={recordedRows()} now={now} />
        </section>
      )}
    </>
  );
}

function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const message = describeError(error);
  const missing = /No BatchCert\(/.test(message);
  return (
    <Notice
      tone="danger"
      title={missing ? "No certified batch with this id on Preprod" : "Could not verify this batch"}
      action={
        <button type="button" className="btn" onClick={onRetry}>
          Retry
        </button>
      }
    >
      <p>
        {missing
          ? "No BatchCert token with this name was minted under the Cadence batch_cert policy. A batch created moments ago appears once Preprod indexes its transaction."
          : message}
      </p>
    </Notice>
  );
}

function BatchBody({ verified, onRefresh }: { verified: Verified; onRefresh: () => void }) {
  const { batch } = verified;
  const { connected } = useWallet();
  const rows = useMemo(() => rowsOf(batch), [batch]);
  const exportCsv = () => {
    const schedules: CsvSchedule[] = batch.schedules.map((s) => ({
      ref: s.ref,
      label: s.label,
      status: s.status,
      revocable: s.revocable,
      datum: s.datum,
      revokedAt: s.revokedAt,
    }));
    downloadText(`cadence-unlock-schedule-${batch.batchId.slice(0, 12)}.csv`, unlockCsv(batch.batchId, schedules));
  };
  const byRef = new Map(batch.schedules.map((s) => [s.ref, s]));

  return (
    <>
      {!batch.certified && (
        <Notice tone="danger" title="This batch is not certified">
          {batch.reason}
        </Notice>
      )}
      {!verified.scriptsOk && (
        <Notice tone="danger" title="The scripts this build derives differ from the deployed ones">
          The blueprint was rebuilt with different validators than the Preprod deployment, so certification cannot be shown. See the
          Protocol page.
        </Notice>
      )}
      {batch.certified && batch.schedules.some((schedule) => !schedule.certified) && (
        <Notice tone="warning" title="Some schedules could not be traced">
          Batch totals include only schedules with verified lineage. Check the certification receipt and the affected schedules' history.
        </Notice>
      )}

      <TermsToCheck schedules={batch.schedules} />

      <Metrics totals={batch.totals} now={batch.now} />

      <div className="batch-grid">
        <section className="panel calendar" aria-labelledby="calendar-heading">
          <div className="panel-head">
            <h2 id="calendar-heading">Unlock schedule</h2>
            <div className="panel-actions">
              <button type="button" className="btn" onClick={exportCsv}>
                Download CSV
              </button>
              <button type="button" className="btn-text" onClick={onRefresh}>
                Refresh
              </button>
            </div>
          </div>
          <Timeline
            rows={rows}
            now={batch.now}
            details={(row) => <ScheduleDetails schedule={byRef.get(row.key)!} mine={connected?.keyHashes ?? []} />}
          />
        </section>

        <Receipt verified={verified} />
      </div>

      <ScheduleTable batch={batch} />
    </>
  );
}

function TermsToCheck({ schedules }: { schedules: ScheduleView[] }) {
  const flagged = schedules.filter((s) => s.risks.length > 0);
  if (flagged.length === 0) return null;
  return (
    <Notice tone="warning" title={`${flagged.length} of ${schedules.length} schedules have terms to check`}>
      <p>Certification proves these schedules are well-formed and funded. It doesn't judge their terms:</p>
      <ul>
        {flagged.map((s) => (
          <li key={s.ref}>
            <strong>{s.label}</strong>: {s.risks.map((r) => r.message).join(" ")}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

const pctOf = (part: bigint, whole: bigint) => (whole === 0n ? "0" : (Number((part * 10000n) / whole) / 100).toFixed(1));

function Metrics({ totals, now }: { totals: UnitFigures[]; now: number }) {
  if (totals.length === 0) return null;
  return (
    <section className="metrics" aria-labelledby="metrics-heading">
      <h2 id="metrics-heading" className="sr-only">
        Batch totals
      </h2>
      {totals.map((t) => {
        const cards: { label: string; value: bigint; hint: string; tone: string }[] = [
          { label: "Locked", value: t.locked, hint: "Not vested yet, still in the contract", tone: "locked" },
          { label: "Vested, not claimed", value: t.vestedUnclaimed, hint: "Claimable now by beneficiaries", tone: "vested" },
          { label: "Released by claims", value: t.claimed, hint: "Released from vesting before fees", tone: "claimed" },
        ];
        const parts = [
          { key: "claimed", value: t.claimed },
          { key: "vested", value: t.vestedUnclaimed },
          { key: "locked", value: t.locked },
          { key: "returned", value: t.returned },
          { key: "recovered", value: t.recovered },
        ];
        return (
          <div key={t.unit} className="metric-group">
            {totals.length > 1 && <h3 className="metric-unit">{unitLabel(t.unit)}</h3>}
            <dl className="metric-cards">
              {cards.map((c) => (
                <div key={c.label} className={`metric metric-${c.tone}`}>
                  <dt>{c.label}</dt>
                  <dd>
                    <span className="metric-value num">{formatQuantity(c.value, t.unit)}</span>
                    <span className="metric-unit-label">{t.unit === LOVELACE ? "ADA" : "units"}</span>
                  </dd>
                  <dd className="metric-hint">
                    {pctOf(c.value, t.granted)}% of granted · {c.hint}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="composition" aria-hidden="true">
              {parts.map((p) =>
                p.value > 0n ? <span key={p.key} className={`comp comp-${p.key}`} style={{ flexGrow: Number(pctOf(p.value, t.granted)) }} /> : null,
              )}
            </div>
            <p className="metric-foot num">
              Granted {formatAmount(t.granted, t.unit)}
              {t.returned > 0n && <> · Returned by revoke {formatAmount(t.returned, t.unit)}</>}
              {t.recovered > 0n && <> · Recovered by cancel {formatAmount(t.recovered, t.unit)}</>} · as of {formatUtc(now)}
            </p>
          </div>
        );
      })}
    </section>
  );
}

const ACTION_LABEL: Record<string, string> = { create: "Created", claim: "Claim", revoke: "Revoke", cancel: "Cancel" };

function ScheduleDetails({ schedule: s, mine }: { schedule: ScheduleView; mine: string[] }) {
  return (
    <details className="details">
      <summary>Terms and history</summary>
      <dl className="kv">
        <dt>Beneficiary</dt>
        <dd>
          <CredentialView value={s.datum.base.beneficiary} mine={mine} />
        </dd>
        <dt>Locker</dt>
        <dd>
          <CredentialView value={s.datum.base.locker} mine={mine} />
        </dd>
        <dt>Revoker</dt>
        <dd>
          <CredentialView value={s.datum.revoker} mine={mine} />
        </dd>
        <dt>Start</dt>
        <dd className="num">{formatUtc(s.datum.base.startTime)}</dd>
        <dt>Cliff</dt>
        <dd className="num">{formatUtc(s.datum.cliffTime)}</dd>
        <dt>End</dt>
        <dd className="num">{formatUtc(s.datum.base.endTime)}</dd>
        <dt>Recovery</dt>
        <dd className="num">
          {formatUtc(s.datum.base.recoveryTime)}
          <span className="dd-note">After this, the locker can cancel and take back anything still unclaimed.</span>
        </dd>
        <dt>Lock address</dt>
        <dd>
          <ExternalLink href={addressUrl(s.lockAddress)} className="mono">
            {shortHash(s.lockAddress, 14, 8)}
          </ExternalLink>
          <span className="dd-note">
            {s.risks.some((r) => r.code === "staked-lock")
              ? "Delegated: the creator chose the stake credential and collects its rewards."
              : "Not delegated: nobody earns staking rewards on this lock."}
          </span>
        </dd>
        <dt>Created as</dt>
        <dd>
          <TxLink hash={s.ref.split("#")[0]!} label={`${shortHash(s.ref, 10, 4)}`} />
        </dd>
        <dt>Live UTxO</dt>
        <dd>{s.live ? <TxLink hash={s.live.txHash} label={`${shortHash(s.live.txHash, 10, 4)}#${s.live.outputIndex}`} /> : "None (finished)"}</dd>
        {s.figures.map((f) => (
          <FigureRows key={f.unit} f={f} />
        ))}
      </dl>
      {!s.certified && <p className="field-error">Lineage not verified: {s.reason}</p>}
      {s.risks.length > 0 && (
        <>
          <h4 className="details-sub">Terms to check</h4>
          <ul className="risk-list">
            {s.risks.map((r) => (
              <li key={r.code}>{r.message}</li>
            ))}
          </ul>
        </>
      )}
      <h4 className="details-sub">Transactions</h4>
      <ol className="history">
        {s.history.map((h) => (
          <li key={h.txHash}>
            <span className="history-action">{ACTION_LABEL[h.action]}</span>
            <TxLink hash={h.txHash} />
            {h.action === "revoke" && h.validUntil !== undefined && <span className="num muted">bound {formatUtc(h.validUntil, { seconds: true })}</span>}
            {h.action === "claim" && h.validFrom !== undefined && <span className="num muted">from {formatUtc(h.validFrom, { seconds: true })}</span>}
          </li>
        ))}
      </ol>
    </details>
  );
}

function FigureRows({ f }: { f: UnitFigures }) {
  return (
    <>
      <dt>Locked / vested / claimed</dt>
      <dd className="num">
        {formatQuantity(f.locked, f.unit)} / {formatQuantity(f.vestedUnclaimed, f.unit)} / {formatQuantity(f.claimed, f.unit)}{" "}
        {f.unit === LOVELACE ? "ADA" : unitLabel(f.unit)}
        {f.returned > 0n && <span className="dd-note">Returned by revoke: {formatAmount(f.returned, f.unit)}</span>}
        {f.recovered > 0n && <span className="dd-note">Recovered by cancel: {formatAmount(f.recovered, f.unit)}</span>}
      </dd>
    </>
  );
}

const RISK_LABEL: Record<ScheduleView["risks"][number]["code"], string> = {
  "short-recovery-window": "Short recovery window",
  "large-bundle": "Many assets",
  "staked-lock": "Delegated lock",
};

function DateCell({ ms }: { ms: number }) {
  return (
    <td className="num">
      {formatUtcDate(ms)}
      <span className="muted block">{formatUtc(ms).slice(11)}</span>
    </td>
  );
}

function ScheduleTable({ batch }: { batch: BatchView }) {
  return (
    <div className="table-wrap" role="region" aria-labelledby="table-caption" tabIndex={0}>
      <table className="table">
        <caption id="table-caption">Schedules in this batch (times in UTC)</caption>
        <thead>
          <tr>
            <th scope="col">Schedule</th>
            <th scope="col">Status</th>
            <th scope="col" className="num-col">
              Granted
            </th>
            <th scope="col" className="num-col">
              Claimed
            </th>
            <th scope="col">Cliff</th>
            <th scope="col">End</th>
            <th scope="col">Recovery</th>
            <th scope="col">Revocable</th>
            <th scope="col">Terms to check</th>
          </tr>
        </thead>
        <tbody>
          {batch.schedules.map((s) => (
            <tr key={s.ref}>
              <th scope="row">
                {s.label}
                <span className="mono muted block">{shortHash(s.ref, 8, 4)}</span>
              </th>
              <td>{statusLabel(s.status)}</td>
              <td className="num-col num">{amountText(s.datum)}</td>
              <td className="num-col num">
                {s.figures.length > 0 ? s.figures.map((f) => formatAmount(f.claimed, f.unit)).join(" + ") : "—"}
              </td>
              <DateCell ms={s.datum.cliffTime} />
              <DateCell ms={s.datum.base.endTime} />
              <DateCell ms={s.datum.base.recoveryTime} />
              <td>{s.revocable ? "Yes" : "No"}</td>
              <td>{s.risks.length === 0 ? "None" : s.risks.map((r) => RISK_LABEL[r.code]).join(", ")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Receipt({ verified }: { verified: Verified }) {
  const { batch, settings, scriptsOk } = verified;
  const traced = batch.schedules.filter((s) => s.certified).length;
  const spends = batch.schedules.reduce((n, s) => n + s.history.length - 1, 0);
  const checks: { ok: boolean; text: string }[] = [
    { ok: batch.certified, text: "BatchCert minted once, into a receipt outside the vesting script" },
    {
      ok: batch.receipt !== null && batch.receipt.scheduleCount === batch.schedules.length,
      text: `Receipt names ${batch.receipt?.scheduleCount ?? "?"} schedules; the mint created ${batch.schedules.length}`,
    },
    { ok: traced === batch.schedules.length, text: `${traced} of ${batch.schedules.length} schedules traced through ${spends} later transactions` },
    { ok: scriptsOk, text: "Script hashes derived from the blueprint match the deployment" },
    { ok: true, text: `Settings live at ${shortHash(settings.ref, 8, 4)}` },
  ];
  const certUnit = `${cadence().scripts.certPolicyId}${batch.batchId}`;
  return (
    <aside className="panel receipt" aria-labelledby="receipt-heading">
      <h2 id="receipt-heading">Certification receipt</h2>
      <ul className="checks">
        {checks.map((c) => (
          <li key={c.text} className={c.ok ? "check-ok" : "check-fail"}>
            <span className="check-mark">{c.ok ? "Pass" : "Fail"}</span> {c.text}
          </li>
        ))}
      </ul>
      <dl className="kv kv-stack">
        <dt>Mint transaction</dt>
        <dd>
          <TxLink hash={batch.mintTxHash} />
        </dd>
        <dt>BatchCert token</dt>
        <dd>
          <ExternalLink href={tokenUrl(certUnit)} className="mono">
            {shortHash(certUnit, 10, 8)}
          </ExternalLink>
        </dd>
        <dt>Creator</dt>
        <dd>
          <CredentialView value={batch.receipt?.creator ?? null} />
        </dd>
        <dt>Certification fee (live Settings)</dt>
        <dd className="num">
          {formatAmount(settings.params.feePerScheduleLovelace, LOVELACE)} per schedule
          {settings.params.paused ? <Badge tone="warning">New batches paused</Badge> : null}
        </dd>
        <dt>Settings NFT</dt>
        <dd className="mono">{shortHash(settingsRef.policyId, 8, 6)}</dd>
      </dl>
      <details className="details">
        <summary>What certification proves</summary>
        <p>
          The batch_cert policy checked every schedule when the batch was minted: start ≤ cliff &lt; end &lt; recovery, a well-formed
          and fully funded bundle, an inline datum and no reference script, plus the fee from the live Settings. This page then
          follows each schedule from that mint transaction through every claim and revoke. A schedule sent straight to the script
          without the mint is not on this calendar.
        </p>
        <p>
          Certified means well-formed and funded, not that the terms are generous. batch_cert accepts a recovery date one moment
          after the end, a long list of assets and any stake credential on the lock. This page flags those terms on each schedule
          so you can judge them yourself.
        </p>
        <p>
          Beneficiaries can claim at any time after the cliff. Before recovery_time, neither the locker nor a revoker can touch
          vested funds; after it, the locker can cancel and take back whatever is still unclaimed.{" "}
          <ExternalLink href={repoFile("spec/cadence.md")}>Read the specification</ExternalLink>.
        </p>
      </details>
      {batch.batchId === DEMO_BATCH_ID && (
        <p className="muted small">
          Demo labels come from the deployment record; {Object.keys(demoLabels).length} schedules, one operator wallet as beneficiary.
        </p>
      )}
    </aside>
  );
}
