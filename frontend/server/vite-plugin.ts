import type { IncomingMessage, ServerResponse } from "node:http";

import type { Plugin } from "vite";

import { readServerEnv, resolveProxyTarget, type ProxyTarget } from "./env.ts";
import { decide, forward, PROXY_PREFIX, type ProxyResponse, STATUS_PATH, statusBody } from "./preprod-proxy.ts";

type Next = (error?: unknown) => void;

async function readBody(req: IncomingMessage, limit: number): Promise<Uint8Array | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) return null;
    chunks.push(chunk as Buffer);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function send(res: ServerResponse, out: ProxyResponse) {
  res.statusCode = out.status;
  res.setHeader("content-type", out.contentType);
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.end(Buffer.from(out.body));
}

const jsonOut = (status: number, value: unknown): ProxyResponse => ({
  status,
  contentType: "application/json",
  body: new TextEncoder().encode(JSON.stringify(value)),
});

/** The connect middleware the dev and preview servers mount. */
export function proxyMiddleware(target: ProxyTarget | null, reason: string | null) {
  return async (req: IncomingMessage, res: ServerResponse, next: Next) => {
    const url = req.url ?? "";
    if (url === STATUS_PATH || url.startsWith(`${STATUS_PATH}?`)) {
      return send(res, jsonOut(200, statusBody(target, reason)));
    }
    if (!url.startsWith(PROXY_PREFIX)) return next();
    try {
      const decision = decide({ method: req.method ?? "GET", url, headers: req.headers });
      if (!decision.ok) {
        return send(res, jsonOut(decision.status, { status_code: decision.status, message: decision.error }));
      }
      if (target === null) {
        return send(res, jsonOut(503, { status_code: 503, message: `Preprod access is not configured: ${reason}` }));
      }
      let body: Uint8Array | undefined;
      if (decision.method === "POST") {
        const read = await readBody(req, decision.maxBody);
        if (read === null) return send(res, jsonOut(413, { status_code: 413, message: "request body too large" }));
        body = read;
      }
      send(res, await forward(target, decision, body));
    } catch {
      send(res, jsonOut(500, { status_code: 500, message: "proxy error" }));
    }
  };
}

/**
 * Mounts the Preprod proxy (`/api/preprod/*`) and its status endpoint on the
 * Vite dev and preview servers, and prints where the key came from (never
 * the key) when the server starts.
 */
export function preprodProxyPlugin(): Plugin {
  let target: ProxyTarget | null = null;
  let reason: string | null = null;
  let notes: string[] = [];

  const announce = (logger: { info(msg: string): void; warn(msg: string): void }, base: string) => {
    for (const note of notes) logger.info(`  Cadence: ${note}`);
    if (target) {
      const name = target.kind === "demeter" ? "Demeter (Blockfrost-compatible, cardano-preprod)" : "Blockfrost (cardano-preprod)";
      logger.info(`  Cadence: Preprod chain proxy at ${base}api/preprod/ -> ${name}, key from ${target.keySource}`);
    } else {
      logger.warn(`  Cadence: Preprod chain proxy at ${base}api/preprod/ is NOT configured: ${reason}`);
      logger.warn("  Cadence: the app shows the recorded demo, unverified, until a key is set.");
    }
  };

  return {
    name: "cadence-preprod-proxy",
    // Dev and preview only (`vite preview` resolves as "serve"): a production
    // build or a test run never reads a provider key.
    apply: (_config, env) => env.command === "serve" && env.mode !== "test",
    configResolved(config) {
      const result = resolveProxyTarget(readServerEnv(config.root));
      notes = result.notes;
      if (result.ok) target = result.target;
      else reason = result.reason;
    },
    configureServer(server) {
      server.middlewares.use(proxyMiddleware(target, reason));
      server.httpServer?.once("listening", () => announce(server.config.logger, server.config.base));
    },
    configurePreviewServer(server) {
      server.middlewares.use(proxyMiddleware(target, reason));
      server.httpServer.once("listening", () => announce(server.config.logger, server.config.base));
    },
  };
}
