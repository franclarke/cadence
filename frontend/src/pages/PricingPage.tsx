import { Link, useTitle } from "../app/router";
import { Badge, ExternalLink, useAsync } from "../components/ui";
import { readLiveSettings } from "../lib/chain";
import { REPO_URL, repoFile } from "../lib/deployment";
import { formatAmount, LOVELACE } from "../lib/format";
import { useChainStatus } from "../lib/status";

// Who pays, for what, and how that compares. Only the Preprod fee is read
// live; mainnet figures are the plan, marked as such.

const MAINNET_FEE_ADA = 25;

const COMPARISON = [
  { tool: "Team Finance", chains: "EVM", model: "About $100 per vesting contract", source: "https://www.bitbond.com/resources/best-token-vesting-tools" },
  { tool: "Bitbond Token Tool", chains: "Several", model: "$99 per vesting setup", source: "https://www.bitbond.com/resources/best-token-vesting-tools" },
  { tool: "Streamflow", chains: "Solana and others", model: "A percentage of the value streamed, plus a fee", source: "https://streamflow.finance" },
  { tool: "Cadence", chains: "Cardano", model: `A flat fee per certified schedule, planned at ${MAINNET_FEE_ADA} ADA`, source: null },
];

export function PricingPage() {
  useTitle("Pricing");
  const chain = useChainStatus();
  const configured = chain.state === "ready" && chain.configured;
  const [settings] = useAsync(configured ? readLiveSettings : null, `pricing:${configured}`);
  const liveFee =
    settings.status === "ok" ? `${formatAmount(settings.value.params.feePerScheduleLovelace, LOVELACE)} per schedule` : null;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <p className="eyebrow">Pricing · for token teams</p>
          <h1>Pay for the proof, not for the lock</h1>
          <p className="lede">
            The vesting contracts are open: anyone can lock tokens in them for free. What a team pays for is a certificate others
            can check, and the tools to run an allocation that changes every month.
          </p>
        </div>
      </header>

      <div className="plans">
        <section className="panel plan" aria-labelledby="plan-open">
          <h2 id="plan-open">Open protocol</h2>
          <p className="plan-price">Free</p>
          <p className="muted">Lock directly in the cadence_vesting script with your own tooling.</p>
          <ul className="plan-list">
            <li>Cliffs, linear vesting and claims at any time</li>
            <li>Opt-in fair revocation that keeps what was earned</li>
            <li>Same on-chain rules as certified schedules</li>
            <li className="plan-no">No certificate, not on the public calendar</li>
          </ul>
        </section>

        <section className="panel plan plan-main" aria-labelledby="plan-cert">
          <div className="plan-head">
            <h2 id="plan-cert">Certified batch</h2>
            <Badge tone="success">Live on Preprod</Badge>
          </div>
          <p className="plan-price">
            {MAINNET_FEE_ADA} ADA <span className="plan-unit">per schedule, planned for mainnet</span>
          </p>
          <p className="muted">
            Preprod charges {liveFee ?? "a test fee"}, read now from the live Settings. One payment per schedule, when the batch is
            created.
          </p>
          <ul className="plan-list">
            <li>batch_cert checks every schedule on-chain before it locks</li>
            <li>A BatchCert token as the batch's receipt</li>
            <li>A public unlock calendar rebuilt from the chain</li>
            <li>CSV import and export, up to 20 schedules per transaction</li>
            <li>M-of-N lockers and revokers through a Smart Wallet</li>
          </ul>
          <Link href="/create" className="btn btn-primary">
            Create a certified batch
          </Link>
        </section>

        <section className="panel plan" aria-labelledby="plan-teams">
          <div className="plan-head">
            <h2 id="plan-teams">Teams</h2>
            <Badge>Planned</Badge>
          </div>
          <p className="plan-price">
            Monthly <span className="plan-unit">subscription, price to be set with pilot teams</span>
          </p>
          <p className="muted">For teams that pay contributors in tokens, where people join and leave every month.</p>
          <ul className="plan-list">
            <li>A hosted calendar page for your token</li>
            <li>Contributor lists managed by CSV, with revoke previews</li>
            <li>Alerts before cliffs and recovery dates</li>
            <li>Exports for accounting</li>
          </ul>
          <ExternalLink href={`${REPO_URL}/issues`}>Ask about a pilot</ExternalLink>
        </section>
      </div>

      <section className="panel" aria-labelledby="example-heading">
        <h2 id="example-heading">What a launch pays</h2>
        <p>
          A token launch with 10 team members, 6 investors and 4 advisors has 20 schedules. That fits in one certified transaction
          and costs <strong className="num">{20 * MAINNET_FEE_ADA} ADA</strong> once, plus about 1 ADA of network fees. After that,
          claims and revokes pay only network fees; Cadence takes nothing from the locked tokens.
        </p>
      </section>

      <section className="panel" aria-labelledby="compare-heading">
        <h2 id="compare-heading">What others charge</h2>
        <div className="table-wrap" role="region" aria-labelledby="compare-heading" tabIndex={0}>
          <table className="table table-wrapping">
            <thead>
              <tr>
                <th scope="col">Tool</th>
                <th scope="col">Chains</th>
                <th scope="col">Pricing model</th>
              </tr>
            </thead>
            <tbody>
              {COMPARISON.map((row) => (
                <tr key={row.tool}>
                  <th scope="row">{row.tool}</th>
                  <td>{row.chains}</td>
                  <td>{row.source ? <ExternalLink href={row.source}>{row.model}</ExternalLink> : row.model}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="small muted">Public prices as listed in December 2026. Cadence's mainnet fee is a plan, not a live price.</p>
      </section>

      <section className="panel" aria-labelledby="faq-heading">
        <h2 id="faq-heading">Questions teams ask</h2>
        <dl className="faq">
          <dt>Can the fee change after I lock?</dt>
          <dd>
            No. The fee is paid once, when the batch is created. It lives in a Settings UTxO, so the protocol can change it for future
            batches without a redeploy, but nothing about a locked schedule depends on it.
          </dd>
          <dt>Can the protocol stop my beneficiaries from claiming?</dt>
          <dd>
            No. The admin can pause new batches, never claims. That rule is in the contract and tested on a local chain.
          </dd>
          <dt>Is it audited?</dt>
          <dd>
            Not yet. Cadence runs on Preprod and builds on Contracts Library v0.2.0, a pre-release. Mainnet comes after an external
            audit, with a capped rollout. <ExternalLink href={repoFile("spec/cadence.md")}>Read the specification</ExternalLink>.
          </dd>
        </dl>
      </section>
    </div>
  );
}
