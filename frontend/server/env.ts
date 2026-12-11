import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { parse } from "dotenv";

// Server-side configuration of the Preprod proxy. Only the keys below are
// ever kept: any other line of an env file (a MNEMONIC, for one) is dropped
// as the file is parsed and never reaches process.env or the client bundle.
//
// Sources, first match wins: the process environment, frontend/.env.local,
// frontend/.env, and for CARDANO_NETWORK / INDEXER_URL only the shared,
// committed ../.env (the cardano-init connection seam).

export const PROVIDER_KEYS = ["DEMETER_API_KEY", "BLOCKFROST_API_KEY", "VITE_BLOCKFROST_API_KEY"] as const;
const SEAM_KEYS = ["CARDANO_NETWORK", "INDEXER_URL"] as const;
type Key = (typeof PROVIDER_KEYS)[number] | (typeof SEAM_KEYS)[number];

export type ServerEnv = Partial<Record<Key, string>> & { sources: Partial<Record<Key, string>> };

function pick(file: string, keys: readonly Key[]): Partial<Record<Key, string>> {
  if (!existsSync(file)) return {};
  const parsed = parse(readFileSync(file));
  const out: Partial<Record<Key, string>> = {};
  for (const key of keys) {
    const value = parsed[key]?.trim();
    if (value) out[key] = value;
  }
  return out;
}

/** Read the proxy's configuration for the frontend package at `frontendDir`. */
export function readServerEnv(
  frontendDir: string,
  processEnv: Record<string, string | undefined> = process.env,
): ServerEnv {
  const all = [...PROVIDER_KEYS, ...SEAM_KEYS];
  const fromProcess: Partial<Record<Key, string>> = {};
  for (const key of all) {
    const value = processEnv[key]?.trim();
    if (value) fromProcess[key] = value;
  }
  const layers: [string, Partial<Record<Key, string>>][] = [
    ["environment", fromProcess],
    ["frontend/.env.local", pick(resolve(frontendDir, ".env.local"), all)],
    ["frontend/.env", pick(resolve(frontendDir, ".env"), all)],
    [".env", pick(resolve(frontendDir, "..", ".env"), SEAM_KEYS)],
  ];

  const env: ServerEnv = { sources: {} };
  for (const [source, values] of layers) {
    for (const [key, value] of Object.entries(values) as [Key, string][]) {
      if (env[key] === undefined) {
        env[key] = value;
        env.sources[key] = source;
      }
    }
  }
  return env;
}

/** Where the proxy forwards to. The URL and headers carry the key: never log or return them. */
export type ProxyTarget = {
  kind: "demeter" | "blockfrost";
  baseUrl: string;
  headers: Record<string, string>;
  /** Which variable and file the key came from, for the startup line. */
  keySource: string;
};

export type TargetResult =
  | { ok: true; target: ProxyTarget; notes: string[] }
  | { ok: false; reason: string; notes: string[] };

const BLOCKFROST_PREPROD = "https://cardano-preprod.blockfrost.io/api/v0";
// Demeter's Blockfrost-compatible API takes the key in the hostname, as
// ../off-chain/src/node.ts does; only a hostname-safe key is accepted.
const DEMETER_KEY = /^[a-z0-9_-]{8,128}$/i;
const BLOCKFROST_ID = /^preprod[A-Za-z0-9]{16,64}$/;

function demeter(key: string, keySource: string): TargetResult {
  if (!DEMETER_KEY.test(key)) {
    return { ok: false, reason: `${keySource} is not a valid Demeter key (letters, digits, - and _ only)`, notes: [] };
  }
  return {
    ok: true,
    notes: [],
    target: {
      kind: "demeter",
      baseUrl: `https://${key}.cardano-preprod.blockfrost-m1.demeter.run/api/v0`,
      headers: {},
      keySource,
    },
  };
}

function blockfrost(key: string, keySource: string): TargetResult {
  if (/^(preview|mainnet)/.test(key)) {
    return { ok: false, reason: `${keySource} is a ${key.slice(0, 7)} Blockfrost project id; Cadence runs on Preprod`, notes: [] };
  }
  if (!BLOCKFROST_ID.test(key)) {
    return { ok: false, reason: `${keySource} is not a Blockfrost Preprod project id (preprod…)`, notes: [] };
  }
  return {
    ok: true,
    notes: [],
    target: { kind: "blockfrost", baseUrl: BLOCKFROST_PREPROD, headers: { project_id: key }, keySource },
  };
}

/**
 * Choose the upstream from the configuration: DEMETER_API_KEY, else
 * BLOCKFROST_API_KEY, else VITE_BLOCKFROST_API_KEY (the implementation plan's
 * name; a `preprod…` value is a Blockfrost project id, anything else a
 * Demeter key). The network is always Preprod.
 */
export function resolveProxyTarget(env: ServerEnv): TargetResult {
  const notes: string[] = [];
  const network = (env.CARDANO_NETWORK ?? "").toLowerCase();
  if (network && network !== "preprod") {
    return { ok: false, reason: `CARDANO_NETWORK=${network}: the Cadence frontend only runs on Preprod`, notes };
  }
  if (env.INDEXER_URL) {
    notes.push("INDEXER_URL is set (a local devnet); the frontend ignores it and reads Preprod.");
  }
  const from = (key: Key) => `${key} (${env.sources[key]})`;
  let result: TargetResult;
  if (env.DEMETER_API_KEY) result = demeter(env.DEMETER_API_KEY, from("DEMETER_API_KEY"));
  else if (env.BLOCKFROST_API_KEY) result = blockfrost(env.BLOCKFROST_API_KEY, from("BLOCKFROST_API_KEY"));
  else if (env.VITE_BLOCKFROST_API_KEY) {
    const key = env.VITE_BLOCKFROST_API_KEY;
    result = /^(preprod|preview|mainnet)/.test(key)
      ? blockfrost(key, from("VITE_BLOCKFROST_API_KEY"))
      : demeter(key, from("VITE_BLOCKFROST_API_KEY"));
  } else {
    result = {
      ok: false,
      reason: "no provider key: set DEMETER_API_KEY or BLOCKFROST_API_KEY in frontend/.env.local (see frontend/.env.example)",
      notes: [],
    };
  }
  return { ...result, notes: [...notes, ...result.notes] };
}
