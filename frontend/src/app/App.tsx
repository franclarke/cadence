import { WalletMenu } from "../components/WalletMenu";
import { DEMO_BATCH_ID, REPO_URL } from "../lib/deployment";
import { AuditPage } from "../pages/AuditPage";
import { BatchPage } from "../pages/BatchPage";
import { CreatePage } from "../pages/CreatePage";
import { ManagePage } from "../pages/ManagePage";
import { PricingPage } from "../pages/PricingPage";
import { Link, matchRoute, usePath, useTitle } from "./router";

const NAV = [
  { href: "/", label: "Calendar", match: (name: string) => name === "batch" },
  { href: "/create", label: "Create", match: (name: string) => name === "create" },
  { href: "/manage", label: "My schedules", match: (name: string) => name === "manage" },
  { href: "/audit", label: "Protocol", match: (name: string) => name === "audit" },
  { href: "/pricing", label: "Pricing", match: (name: string) => name === "pricing" },
];

export function App() {
  const path = usePath();
  const route = matchRoute(path, DEMO_BATCH_ID);
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar-inner">
          <Link href="/" className="brand" aria-label="Cadence, unlock calendar">
            Cadence
          </Link>
          <span className="network-chip" title="All reads and submissions go to the Cardano Preprod testnet">
            Preprod
          </span>
          <nav className="nav" aria-label="Main">
            <ul>
              {NAV.map((item) => {
                const current = item.match(route.name);
                return (
                  <li key={item.href}>
                    <Link href={item.href} aria-current={current ? "page" : undefined} className={current ? "is-current" : undefined}>
                      {item.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
          <WalletMenu />
        </div>
      </header>
      <main id="main" tabIndex={-1}>
        {route.name === "batch" && <BatchPage key={route.batchId} batchId={route.batchId} isDefault={route.isDefault} />}
        {route.name === "create" && <CreatePage />}
        {route.name === "manage" && <ManagePage />}
        {route.name === "audit" && <AuditPage />}
        {route.name === "pricing" && <PricingPage />}
        {route.name === "not-found" && <NotFound />}
      </main>
      <footer className="footer">
        <p>
          Cadence: certified cliff vesting on Cardano Preprod, built on contracts-library v0.2.0 (pre-release, unaudited).{" "}
          <a href={REPO_URL} target="_blank" rel="noopener noreferrer">
            Source
          </a>
        </p>
      </footer>
    </>
  );
}

function NotFound() {
  useTitle("Not found");
  return (
    <div className="page">
      <h1>Page not found</h1>
      <p>
        Try the <Link href="/">unlock calendar</Link>, or open a batch at <span className="mono">/batch/&lt;batch id&gt;</span>.
      </p>
    </div>
  );
}
