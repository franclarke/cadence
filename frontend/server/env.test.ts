import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readServerEnv, resolveProxyTarget } from "./env.ts";

const BF_ID = "preprodAbCdEfGhIjKlMnOpQrStUvWx12";

function project(files: { local?: string; env?: string; root?: string }) {
  const root = mkdtempSync(join(tmpdir(), "cadence-env-"));
  const frontend = join(root, "frontend");
  mkdirSync(frontend);
  if (files.local !== undefined) writeFileSync(join(frontend, ".env.local"), files.local);
  if (files.env !== undefined) writeFileSync(join(frontend, ".env"), files.env);
  if (files.root !== undefined) writeFileSync(join(root, ".env"), files.root);
  return frontend;
}

describe("readServerEnv", () => {
  it("keeps only the provider and seam keys: a MNEMONIC in the same file is dropped", () => {
    const dir = project({ local: `MNEMONIC=abandon abandon art\nDEMETER_API_KEY=dmtr_key_123\nOTHER=x\n` });
    const env = readServerEnv(dir, {});
    expect(env.DEMETER_API_KEY).toBe("dmtr_key_123");
    expect(JSON.stringify(env)).not.toContain("abandon");
    expect(Object.keys(env)).not.toContain("MNEMONIC");
    expect(Object.keys(env)).not.toContain("OTHER");
  });

  it("never reads provider keys from the shared root .env, only its network seam", () => {
    const dir = project({ root: `CARDANO_NETWORK=preprod\nINDEXER_URL=\nDEMETER_API_KEY=from_root_123\n` });
    const env = readServerEnv(dir, {});
    expect(env.DEMETER_API_KEY).toBeUndefined();
    expect(env.CARDANO_NETWORK).toBe("preprod");
  });

  it("prefers the process environment, then .env.local, then .env", () => {
    const dir = project({ local: `BLOCKFROST_API_KEY=${BF_ID}\n`, env: `BLOCKFROST_API_KEY=preprodOtherOtherOtherOther99\n` });
    expect(readServerEnv(dir, {}).BLOCKFROST_API_KEY).toBe(BF_ID);
    expect(readServerEnv(dir, { BLOCKFROST_API_KEY: "preprodFromProcessFromProcess1" }).BLOCKFROST_API_KEY).toBe(
      "preprodFromProcessFromProcess1",
    );
    expect(readServerEnv(dir, {}).sources.BLOCKFROST_API_KEY).toBe("frontend/.env.local");
  });
});

describe("resolveProxyTarget", () => {
  const env = (values: Record<string, string>) => ({ ...values, sources: Object.fromEntries(Object.keys(values).map((k) => [k, "test"])) });

  it("uses Demeter first, with the key in the Preprod hostname", () => {
    const r = resolveProxyTarget(env({ DEMETER_API_KEY: "dmtr_abc123xyz", BLOCKFROST_API_KEY: BF_ID }));
    expect(r.ok && r.target.kind).toBe("demeter");
    expect(r.ok && r.target.baseUrl).toBe("https://dmtr_abc123xyz.cardano-preprod.blockfrost-m1.demeter.run/api/v0");
  });

  it("uses a Blockfrost project id as a header against the fixed Preprod host", () => {
    const r = resolveProxyTarget(env({ BLOCKFROST_API_KEY: BF_ID }));
    expect(r.ok && r.target).toMatchObject({
      kind: "blockfrost",
      baseUrl: "https://cardano-preprod.blockfrost.io/api/v0",
      headers: { project_id: BF_ID },
    });
  });

  it("reads VITE_BLOCKFROST_API_KEY as Blockfrost when it starts with preprod, else as Demeter", () => {
    expect(resolveProxyTarget(env({ VITE_BLOCKFROST_API_KEY: BF_ID })).ok).toBe(true);
    const r = resolveProxyTarget(env({ VITE_BLOCKFROST_API_KEY: "dmtr_demeter_key1" }));
    expect(r.ok && r.target.kind).toBe("demeter");
  });

  it("refuses other networks and hostname-unsafe keys", () => {
    expect(resolveProxyTarget(env({ BLOCKFROST_API_KEY: "previewAbCdEfGhIjKlMnOpQrStUv" })).ok).toBe(false);
    expect(resolveProxyTarget(env({ BLOCKFROST_API_KEY: "mainnetAbCdEfGhIjKlMnOpQrStUv" })).ok).toBe(false);
    expect(resolveProxyTarget(env({ DEMETER_API_KEY: "evil.com/x#" })).ok).toBe(false);
    expect(resolveProxyTarget(env({ CARDANO_NETWORK: "mainnet", BLOCKFROST_API_KEY: BF_ID })).ok).toBe(false);
  });

  it("explains a missing key and notes a devnet INDEXER_URL", () => {
    const r = resolveProxyTarget(env({ INDEXER_URL: "http://localhost:8080/api/v1" }));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/frontend\/\.env\.example/);
    expect(r.notes.join(" ")).toMatch(/INDEXER_URL/);
  });
});
