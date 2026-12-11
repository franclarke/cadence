// Browser-bundle smoke check (Phase 4 exit gate).
//
// 1. Production `vite build` with sentinel provider keys and a sentinel
//    MNEMONIC in the environment: none of them may reach dist/, and no chunk
//    may import a Node built-in (`node:*` or a bare `fs`, `vm`, ...).
// 2. The app's chain module (src/lib/chain.ts: CadenceContract, Settings and
//    quorum_auth derivation) bundled with the same browser config and
//    polyfills, then run: every script hash it derives must equal the one
//    recorded in ../off-chain/deployments/preprod.json.
//
// Needs ../off-chain/dist (built by `just frontend` / `just -f frontend/Justfile prepare`).
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const SENTINELS = {
  VITE_BLOCKFROST_API_KEY: "preprodSMOKEviteKEY0000000000000001",
  BLOCKFROST_API_KEY: "preprodSMOKEbfKEY000000000000000002",
  DEMETER_API_KEY: "smoke-demeter-key-0000000003",
  MNEMONIC: "smoke sentinel mnemonic words that must never ship",
};
const BUILTINS = ["assert", "child_process", "crypto", "dns", "fs", "http", "https", "module", "net", "os", "path", "stream", "tls", "url", "util", "vm", "worker_threads", "zlib"];
const builtinImport = new RegExp(
  String.raw`(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)["'](?:node:[\w/]+|(?:${BUILTINS.join("|")})(?:/[\w/]+)?)["']`,
);

const failures = [];
const check = (ok, message) => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${message}`);
  if (!ok) failures.push(message);
};

function filesUnder(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

Object.assign(process.env, SENTINELS);

console.log("1/2 production build (sentinel keys in the environment)");
await build({ root, logLevel: "warn" });
const dist = join(root, "dist");
const shipped = filesUnder(dist).filter((f) => /\.(js|html|css|json|map)$/.test(f));
check(shipped.some((f) => f.endsWith("index.html")), "dist/index.html exists");
for (const [name, value] of Object.entries(SENTINELS)) {
  const leaks = shipped.filter((f) => readFileSync(f, "utf8").includes(value));
  check(leaks.length === 0, `${name} is not in the bundle${leaks.length ? ` (found in ${leaks.join(", ")})` : ""}`);
}
const nodeImports = shipped.filter((f) => f.endsWith(".js") && builtinImport.test(readFileSync(f, "utf8")));
check(nodeImports.length === 0, `no chunk imports a Node built-in${nodeImports.length ? ` (${nodeImports.join(", ")})` : ""}`);

console.log("2/2 chain module bundled for the browser, run under Node");
const out = mkdtempSync(join(tmpdir(), "cadence-smoke-"));
try {
  await build({
    root,
    logLevel: "warn",
    build: {
      outDir: out,
      emptyOutDir: true,
      copyPublicDir: false,
      lib: { entry: join(root, "scripts/smoke-entry.ts"), formats: ["es"], fileName: "smoke" },
    },
  });
  const entry = filesUnder(out).find((f) => /smoke\.m?js$/.test(f));
  check(Boolean(entry), "smoke bundle written");
  const bundled = filesUnder(out).filter((f) => f.endsWith(".js"));
  check(!bundled.some((f) => builtinImport.test(readFileSync(f, "utf8"))), "smoke bundle imports no Node built-in");
  const { scriptChecks } = await import(pathToFileURL(entry).href);
  const rows = scriptChecks();
  check(rows.length === 7, `derived ${rows.length} script identities`);
  for (const row of rows) check(row.ok, `${row.name}: ${row.derived}${row.ok ? "" : ` != recorded ${row.recorded}`}`);
} finally {
  rmSync(out, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\nbundle smoke: ${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nbundle smoke: all checks passed");
