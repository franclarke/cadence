import { bundledBlueprint } from "cadence-off-chain";

import { Link, useTitle } from "../app/router";
import { AddressLink, Badge, ExternalLink, Loading, Notice, TxLink, useAsync } from "../components/ui";
import { blueprintReady, readLiveSettings, readLiveWalletConfig, scriptChecks } from "../lib/chain";
import { DEMO_BATCH_ID, DEMO_STEPS, demo, ISSUE_93_URL, repoFile } from "../lib/deployment";
import { formatAmount, formatUtc, LOVELACE, shortHash } from "../lib/format";
import { useChainStatus } from "../lib/status";
import { describeError } from "../lib/tx";

const PROTECTIONS = [
  {
    id: "COLD-02",
    title: "Malformed time windows",
    check: "Every schedule needs start ≤ cliff < end < recovery, and credentials that can actually sign (28-byte hashes, never the vesting script or the cert policy).",
  },
  {
    id: "CREA-01",
    title: "Malformed bundles",
    check: "Every bundle is non-empty, strictly ordered by (policy, asset name) and has positive totals.",
  },
  {
    id: "CREA-02",
    title: "Underfunded or unclean locks",
    check: "Every vesting output holds at least each listed total, nothing unlisted (is_clean), an inline datum and no reference script.",
  },
];

const TESTS = [
  { path: "on-chain/validators/batch_cert.test.ak", what: "batch_cert: Issue #93 checks, fee and pause" },
  { path: "on-chain/validators/cadence_vesting.test.ak", what: "Claim with cliff, Revoke math and guards, Cancel" },
  { path: "on-chain/validators/quorum_auth.test.ak", what: "2-of-3 quorum_auth" },
  { path: "on-chain/lib/cadence_types.test.ak", what: "Frozen bundle property tests" },
  { path: "off-chain/src/cadence.integration.test.ts", what: "Yaci DevKit end-to-end, including rejected transactions" },
];

export function AuditPage() {
  useTitle("Protocol and audit");
  const chain = useChainStatus();
  const configured = chain.state === "ready" && chain.configured;
  const [settings, reloadSettings] = useAsync(configured ? readLiveSettings : null, `s:${configured}`);
  const [walletConfig, reloadWallet] = useAsync(configured ? readLiveWalletConfig : null, `w:${configured}`);
  const checks = blueprintReady ? scriptChecks() : [];
  const preamble = (bundledBlueprint?.preamble ?? {}) as { compiler?: { name?: string; version?: string }; plutusVersion?: string };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <p className="eyebrow">Protocol · Preprod</p>
          <h1>Protocol and audit</h1>
          <p className="lede">What is deployed, what it checks, and the transactions that show it working. Live values are read from Preprod now.</p>
        </div>
      </header>

      <section className="panel" aria-labelledby="scripts-heading">
        <div className="panel-head">
          <h2 id="scripts-heading">Scripts</h2>
          {blueprintReady && (checks.every((c) => c.ok) ? <Badge tone="success">All match the deployment</Badge> : <Badge tone="danger">Mismatch</Badge>)}
        </div>
        {!blueprintReady ? (
          <Notice tone="warning" title="No blueprint in this build">
            Build the on-chain component first (<code>just frontend</code> does).
          </Notice>
        ) : (
          <div className="table-wrap" role="region" aria-labelledby="scripts-caption" tabIndex={0}>
            <table className="table">
              <caption id="scripts-caption">Hashes this build derives from the blueprint, against the Preprod deployment record</caption>
              <thead>
                <tr>
                  <th scope="col">Script</th>
                  <th scope="col">Derived here</th>
                  <th scope="col">Deployed</th>
                  <th scope="col">Match</th>
                </tr>
              </thead>
              <tbody>
                {checks.map((c) => (
                  <tr key={c.name}>
                    <th scope="row">{c.name}</th>
                    <td className="mono" title={c.derived}>
                      {shortHash(c.derived, 12, 8)}
                    </td>
                    <td className="mono" title={c.recorded}>
                      {shortHash(c.recorded, 12, 8)}
                    </td>
                    <td>{c.ok ? "Yes" : "No"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <dl className="kv kv-cols">
          <div className="kv-group">
            <dt>Compiler</dt>
            <dd className="mono">
              {preamble.compiler?.name ?? "Aiken"} {preamble.compiler?.version ?? "unknown"}
            </dd>
            <dt>Plutus</dt>
            <dd className="mono">{preamble.plutusVersion ?? "v3"}</dd>
          </div>
          <div className="kv-group">
            <dt>contracts-library</dt>
            <dd className="mono">v0.2.0 (Aiken) · @contracts-library/meshjs 0.2.0</dd>
            <dt>MeshJS</dt>
            <dd className="mono">@meshsdk/core 2.0.1</dd>
          </div>
        </dl>
        <p className="small muted">
          contracts-library v0.2.0 is a pre-release and has not been audited. Cadence runs on Preprod only.
        </p>
      </section>

      <section className="panel" aria-labelledby="settings-heading">
        <h2 id="settings-heading">Live Settings</h2>
        {chain.state === "ready" && !chain.configured && (
          <Notice tone="warning" title="Preprod access is not configured">
            Live values need a Preprod key in <code>frontend/.env.local</code>.
          </Notice>
        )}
        {settings.status === "loading" && <Loading>Reading the Settings UTxO…</Loading>}
        {settings.status === "error" && (
          <Notice tone="danger" title="Could not read Settings" action={<button type="button" className="btn" onClick={reloadSettings}>Retry</button>}>
            {describeError(settings.error)}
          </Notice>
        )}
        {settings.status === "ok" && (
          <dl className="kv">
            <dt>New batches</dt>
            <dd>{settings.value.params.paused ? <Badge tone="warning">Paused</Badge> : <Badge tone="success">Accepted</Badge>} Claims are never paused.</dd>
            <dt>Certification fee</dt>
            <dd className="num">{formatAmount(settings.value.params.feePerScheduleLovelace, LOVELACE)} per schedule</dd>
            <dt>Treasury</dt>
            <dd>
              <AddressLink address={settings.value.params.treasuryAddress} />
            </dd>
            <dt>Pending change</dt>
            <dd className="num">
              {settings.value.pending
                ? `${formatAmount(settings.value.pending.params.feePerScheduleLovelace, LOVELACE)}, paused = ${settings.value.pending.params.paused}, from ${formatUtc(settings.value.pending.applyAfter)}`
                : "None"}
            </dd>
            <dt>Settings UTxO</dt>
            <dd>
              <TxLink hash={settings.value.ref.split("#")[0]!} label={shortHash(settings.value.ref, 10, 4)} />
            </dd>
          </dl>
        )}
        <h3>Organizational quorum (WalletConfig)</h3>
        {walletConfig.status === "loading" && <Loading>Reading the WalletConfig UTxO…</Loading>}
        {walletConfig.status === "error" && (
          <Notice tone="danger" title="Could not read the WalletConfig" action={<button type="button" className="btn" onClick={reloadWallet}>Retry</button>}>
            {describeError(walletConfig.error)}
          </Notice>
        )}
        {walletConfig.status === "ok" && (
          <>
            <p>
              The demo's locker and revoker is the <span className="mono">quorum_auth</span> script: any{" "}
              <strong>{walletConfig.value.threshold}</strong> of these {walletConfig.value.members.length} keys must sign.
            </p>
            <ul className="plain-list mono">
              {walletConfig.value.members.map((m) => {
                const member = demo.operator.members.find((x) => x.keyHash === m);
                return (
                  <li key={m}>
                    {member ? `${member.role} ` : ""}
                    {shortHash(m, 10, 6)}
                  </li>
                );
              })}
            </ul>
            <p className="small muted">{demo.operator.note}</p>
          </>
        )}
      </section>

      <section className="panel" aria-labelledby="issue-heading">
        <h2 id="issue-heading">contracts-library Issue #93, closed on chain</h2>
        <p>
          contracts-library's linear vesting leaves lock checks to off-chain builders (
          <ExternalLink href={ISSUE_93_URL}>Issue #93</ExternalLink>). Cadence's batch_cert minting policy enforces them for every schedule
          in a certified batch (<ExternalLink href={repoFile("on-chain/validators/batch_cert.ak")}>batch_cert.ak</ExternalLink>,{" "}
          <ExternalLink href={repoFile("spec/cadence.md")}>spec §5.2</ExternalLink>).
        </p>
        <dl className="kv protections">
          {PROTECTIONS.map((p) => (
            <div key={p.id} className="kv-group">
              <dt>
                <span className="mono">{p.id}</span> · {p.title}
              </dt>
              <dd>{p.check}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="panel" aria-labelledby="evidence-heading">
        <h2 id="evidence-heading">Evidence on Preprod</h2>
        <p>
          The demo installation, one transaction per step. Its batch is the <Link href={`/batch/${DEMO_BATCH_ID}`}>calendar on the home page</Link>.
        </p>
        <div className="table-wrap" role="region" aria-labelledby="evidence-caption" tabIndex={0}>
          <table className="table">
            <caption id="evidence-caption">Confirmed transactions of the Preprod demo</caption>
            <thead>
              <tr>
                <th scope="col">Step</th>
                <th scope="col">What it did</th>
                <th scope="col">Transaction</th>
              </tr>
            </thead>
            <tbody>
              {DEMO_STEPS.map((s) => {
                const step = demo.steps[s.key];
                return (
                  <tr key={s.key}>
                    <th scope="row" className="mono">
                      {s.key}
                    </th>
                    <td>{s.title}</td>
                    <td>{step ? <TxLink hash={step.txHash} /> : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <h3>Test suites</h3>
        <ul className="plain-list">
          {TESTS.map((t) => (
            <li key={t.path}>
              <ExternalLink href={repoFile(t.path)} className="mono">
                {t.path}
              </ExternalLink>{" "}
              <span className="muted">· {t.what}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel" aria-labelledby="limits-heading">
        <h2 id="limits-heading">Trust model and limits</h2>
        <ul className="prose-list">
          <li>
            Certification is proven by lineage. Anyone can send funds straight to the vesting script; such a lock has no BatchCert and is
            not on this calendar.
          </li>
          <li>
            Beneficiaries can claim at any time after the cliff. Before recovery_time, the locker and a revoker have no power over vested
            funds. After it, the locker can cancel and recover everything still unclaimed.
          </li>
          <li>A revoke returns only the unvested part; the vested part stays in a frozen, irrevocable output for the beneficiary.</li>
          <li>One transaction certifies at most 20 schedules.</li>
          <li>The demo's three quorum keys belong to one operator. They show how 2-of-3 works, not independent custody.</li>
        </ul>
      </section>
    </div>
  );
}
