import type { ProxyTarget } from "./env.ts";

// A narrow same-origin proxy to one fixed Preprod Blockfrost-compatible API.
// The upstream comes only from the server's configuration; a request picks
// nothing but a path from the allow-list below, with validated query values.
// Everything else is refused before any upstream call.

export const PROXY_PREFIX = "/api/preprod/";
export const STATUS_PATH = "/api/cadence/status";

const HEX64 = "[0-9a-f]{64}";
const HEX56 = "[0-9a-f]{56}";
const UNIT = "[0-9a-f]{56}(?:[0-9a-f]{2}){0,32}";
const ADDR = "addr_test1[02-9ac-hj-np-z]{20,200}";

type Route = { method: "GET" | "POST"; pattern: RegExp; query: readonly string[]; maxBody?: number; contentType?: string };

const route = (method: Route["method"], path: string, query: readonly string[] = [], extra: Partial<Route> = {}): Route => ({
  method,
  pattern: new RegExp(`^${path}$`),
  query,
  ...extra,
});

const PAGED = ["count", "page", "order"] as const;

/** Every upstream call the app makes: chain tip, parameters, UTxOs, txs, assets, submit, evaluate. */
export const ROUTES: readonly Route[] = [
  route("GET", "blocks/latest"),
  route("GET", `blocks/(?:${HEX64}|\\d{1,12})`),
  route("GET", "epochs/latest/parameters"),
  route("GET", "genesis"),
  route("GET", `addresses/${ADDR}/utxos`, PAGED),
  route("GET", `addresses/${ADDR}/utxos/${UNIT}`, PAGED),
  route("GET", `addresses/${ADDR}/transactions`, PAGED),
  route("GET", `txs/${HEX64}`),
  route("GET", `txs/${HEX64}/(?:utxos|redeemers)`),
  route("GET", `assets/${UNIT}`),
  route("GET", `assets/${UNIT}/history`, PAGED),
  route("GET", `scripts/${HEX56}(?:/cbor)?`),
  route("POST", "tx/submit", [], { maxBody: 32 * 1024, contentType: "application/cbor" }),
  route("POST", "utils/txs/evaluate(?:/utxos)?", [], { maxBody: 512 * 1024, contentType: "application/json" }),
];

const QUERY_VALUE: Record<string, RegExp> = {
  count: /^(?:[1-9]|[1-9]\d|100)$/,
  page: /^[1-9]\d{0,4}$/,
  order: /^(?:asc|desc)$/,
};

export type ProxyRequest = {
  method: string;
  /** Request URL path and query, e.g. `/api/preprod/txs/…?count=5`. */
  url: string;
  headers: Record<string, string | string[] | undefined>;
};

export type Decision =
  | { ok: true; method: "GET" | "POST"; upstreamPath: string; maxBody: number; contentType?: string }
  | { ok: false; status: number; error: string };

const header = (h: ProxyRequest["headers"], name: string) => {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
};

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;

/**
 * Whether the browser sent this from the app's own origin. Cross-site pages
 * (and DNS-rebinding hosts) are refused, so no other site can spend the key's
 * quota through a local server.
 */
function sameOrigin(req: ProxyRequest): boolean {
  const host = header(req.headers, "host") ?? "";
  if (!LOCAL_HOST.test(host)) return false;
  const site = header(req.headers, "sec-fetch-site");
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  const origin = header(req.headers, "origin");
  return origin === undefined || origin === `http://${host}`;
}

/** Decide what to do with a request under PROXY_PREFIX, without contacting anything. */
export function decide(req: ProxyRequest): Decision {
  if (!sameOrigin(req)) return { ok: false, status: 403, error: "cross-origin requests are refused" };
  let url: URL;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    return { ok: false, status: 400, error: "bad request URL" };
  }
  if (!url.pathname.startsWith(PROXY_PREFIX)) return { ok: false, status: 404, error: "not found" };
  const path = url.pathname.slice(PROXY_PREFIX.length);
  // Reject any encoding trick before matching: the allow-list is over plain paths.
  if (path.includes("%") || path.includes("..") || path.includes("//")) {
    return { ok: false, status: 400, error: "unsupported path" };
  }
  const candidates = ROUTES.filter((r) => r.pattern.test(path));
  if (candidates.length === 0) return { ok: false, status: 404, error: "endpoint not allowed" };
  const match = candidates.find((r) => r.method === req.method);
  if (!match) return { ok: false, status: 405, error: "method not allowed" };

  const query = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    if (!match.query.includes(key) || !QUERY_VALUE[key]!.test(value) || query.has(key)) {
      return { ok: false, status: 400, error: `query parameter not allowed: ${key}` };
    }
    query.set(key, value);
  }
  if (match.method === "POST") {
    const type = (header(req.headers, "content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== match.contentType) return { ok: false, status: 415, error: `expected ${match.contentType}` };
  }
  const search = query.toString();
  return {
    ok: true,
    method: match.method,
    upstreamPath: search ? `${path}?${search}` : path,
    maxBody: match.maxBody ?? 0,
    ...(match.contentType ? { contentType: match.contentType } : {}),
  };
}

export type ProxyResponse = { status: number; contentType: string; body: Uint8Array };

const json = (status: number, value: unknown): ProxyResponse => ({
  status,
  contentType: "application/json",
  body: new TextEncoder().encode(JSON.stringify(value)),
});

/**
 * Forward an allowed request to the configured upstream. Upstream failures
 * come back as 502 with a generic message: the upstream URL (a Demeter key
 * sits in its hostname) is never echoed.
 */
export async function forward(
  target: ProxyTarget,
  decision: Extract<Decision, { ok: true }>,
  body: Uint8Array | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<ProxyResponse> {
  const headers: Record<string, string> = { ...target.headers, accept: "application/json" };
  if (decision.contentType) headers["content-type"] = decision.contentType;
  let response: Response;
  try {
    response = await fetchImpl(`${target.baseUrl}/${decision.upstreamPath}`, {
      method: decision.method,
      headers,
      ...(decision.method === "POST" ? { body: new Uint8Array(body ?? []).buffer } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return json(502, { status_code: 502, error: "Bad Gateway", message: "The Preprod provider could not be reached." });
  }
  const type = response.headers.get("content-type") ?? "";
  const contentType = type.startsWith("application/json") ? "application/json" : "text/plain; charset=utf-8";
  return { status: response.status, contentType, body: new Uint8Array(await response.arrayBuffer()) };
}

/** The answer of STATUS_PATH: whether chain access is configured, and through whom. No key. */
export function statusBody(target: ProxyTarget | null, reason: string | null) {
  return {
    network: "preprod",
    configured: target !== null,
    provider: target?.kind ?? null,
    ...(reason ? { reason } : {}),
  };
}
