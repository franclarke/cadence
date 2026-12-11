import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ProxyTarget } from "./env.ts";
import { decide, forward } from "./preprod-proxy.ts";
import { proxyMiddleware } from "./vite-plugin.ts";

const TX = "eaf769e69b0570070205ac0147ad24eb650aed5bcfc9ff7286f44e4433b7908b";
const ADDR = "addr_test1wzl0raacsytva8hnhnx3ksymc8tjlm7jzp9rddxyfh36neqdmxa6c";
const UNIT = "aaf174498f5eb8d6f353d69e7edd86ca7bd4139ab9f1adb7767201b9add9bdb579ec4343db6c3ee821431b5089283bc2fde7c4d035c30b83665206c0";
const local = { host: "localhost:5173" };

const get = (url: string, headers: Record<string, string> = local) => decide({ method: "GET", url, headers });

describe("decide", () => {
  it("allows exactly the reads and writes the app makes", () => {
    for (const url of [
      "/api/preprod/blocks/latest",
      "/api/preprod/epochs/latest/parameters",
      `/api/preprod/txs/${TX}`,
      `/api/preprod/txs/${TX}/utxos`,
      `/api/preprod/txs/${TX}/redeemers`,
      `/api/preprod/addresses/${ADDR}/utxos?count=100&page=2`,
      `/api/preprod/addresses/${ADDR}/utxos/${UNIT}?count=100&page=1`,
      `/api/preprod/addresses/${ADDR}/transactions?order=asc&count=100&page=1`,
      `/api/preprod/assets/${UNIT}`,
      `/api/preprod/assets/${UNIT}/history?order=asc`,
    ]) {
      expect(get(url), url).toMatchObject({ ok: true, method: "GET" });
    }
    expect(decide({ method: "POST", url: "/api/preprod/tx/submit", headers: { ...local, "content-type": "application/cbor" } })).toMatchObject({
      ok: true,
      upstreamPath: "tx/submit",
      maxBody: 32768,
    });
  });

  it("refuses anything else before contacting the upstream", () => {
    expect(get("/api/preprod/accounts/stake_test1xyz")).toMatchObject({ ok: false, status: 404 });
    expect(get("/api/preprod/network")).toMatchObject({ ok: false, status: 404 });
    expect(get(`/api/preprod/txs/${TX}/metadata`)).toMatchObject({ ok: false, status: 404 });
    expect(get("/api/preprod/addresses/addr1qmainnet000000000000000000000/utxos")).toMatchObject({ ok: false });
    expect(get("/api/preprod/blocks/latest/../../../evil")).toMatchObject({ ok: false });
    expect(get("/api/preprod/blocks%2Flatest")).toMatchObject({ ok: false, status: 400 });
    expect(get("/api/preprod/blocks/latest?url=http://evil")).toMatchObject({ ok: false, status: 400 });
    expect(get(`/api/preprod/addresses/${ADDR}/utxos?count=1000`)).toMatchObject({ ok: false, status: 400 });
    expect(get(`/api/preprod/addresses/${ADDR}/utxos?count=1&count=2`)).toMatchObject({ ok: false, status: 400 });
    expect(get("/api/preprod/tx/submit")).toMatchObject({ ok: false, status: 405 });
    expect(decide({ method: "POST", url: "/api/preprod/tx/submit", headers: { ...local, "content-type": "text/plain" } })).toMatchObject({
      ok: false,
      status: 415,
    });
    expect(decide({ method: "DELETE", url: "/api/preprod/blocks/latest", headers: local })).toMatchObject({ ok: false, status: 405 });
  });

  it("refuses cross-site callers and foreign hosts (DNS rebinding)", () => {
    expect(get("/api/preprod/blocks/latest", { ...local, "sec-fetch-site": "cross-site" })).toMatchObject({ ok: false, status: 403 });
    expect(get("/api/preprod/blocks/latest", { ...local, origin: "https://evil.example" })).toMatchObject({ ok: false, status: 403 });
    expect(get("/api/preprod/blocks/latest", { host: "evil.example:5173" })).toMatchObject({ ok: false, status: 403 });
    expect(get("/api/preprod/blocks/latest", { ...local, origin: "http://localhost:5173", "sec-fetch-site": "same-origin" })).toMatchObject({
      ok: true,
    });
  });
});

describe("forward", () => {
  const target: ProxyTarget = { kind: "demeter", baseUrl: "https://secretkey123.example.invalid/api/v0", headers: {}, keySource: "test" };

  it("never echoes the upstream URL (which can hold the key) when the upstream fails", async () => {
    const decision = get("/api/preprod/blocks/latest");
    if (!decision.ok) throw new Error("expected ok");
    const failing = (async () => {
      throw new Error("getaddrinfo ENOTFOUND secretkey123.example.invalid");
    }) as unknown as typeof fetch;
    const out = await forward(target, decision, undefined, failing);
    expect(out.status).toBe(502);
    expect(new TextDecoder().decode(out.body)).not.toContain("secretkey123");
  });
});

describe("proxy middleware over HTTP", () => {
  let upstream: Server;
  let app: Server;
  let appUrl = "";
  const seen: { method: string; url: string; projectId: string | undefined; body: string }[] = [];

  const listen = (server: Server) =>
    new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`127.0.0.1:${(server.address() as AddressInfo).port}`)));

  const readAll = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("hex");
  };

  beforeAll(async () => {
    upstream = createServer(async (req, res) => {
      seen.push({ method: req.method!, url: req.url!, projectId: req.headers["project_id"] as string | undefined, body: await readAll(req) });
      res.setHeader("content-type", "application/json");
      res.setHeader("set-cookie", "upstream=1");
      res.end(JSON.stringify({ ok: true, url: req.url }));
    });
    const upstreamHost = await listen(upstream);
    const target: ProxyTarget = {
      kind: "blockfrost",
      baseUrl: `http://${upstreamHost}/api/v0`,
      headers: { project_id: "preprodTESTKEY" },
      keySource: "test",
    };
    const middleware = proxyMiddleware(target, null);
    app = createServer((req, res) => {
      middleware(req, res, () => {
        res.statusCode = 404;
        res.end("next");
      });
    });
    appUrl = `http://${await listen(app)}`;
  });

  afterAll(() => {
    upstream.close();
    app.close();
  });

  it("forwards an allowed GET to the fixed upstream with the key header, and strips upstream headers", async () => {
    const res = await fetch(`${appUrl}/api/preprod/txs/${TX}/utxos`);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(seen.at(-1)).toMatchObject({ method: "GET", url: `/api/v0/txs/${TX}/utxos`, projectId: "preprodTESTKEY" });
  });

  it("forwards a submit body as bytes and refuses an oversized one", async () => {
    const ok = await fetch(`${appUrl}/api/preprod/tx/submit`, {
      method: "POST",
      headers: { "content-type": "application/cbor" },
      body: new Uint8Array([0x84, 0xa0]),
    });
    expect(ok.status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ method: "POST", url: "/api/v0/tx/submit", body: "84a0" });
    const big = await fetch(`${appUrl}/api/preprod/tx/submit`, {
      method: "POST",
      headers: { "content-type": "application/cbor" },
      body: new Uint8Array(40 * 1024),
    });
    expect(big.status).toBe(413);
  });

  it("answers the status endpoint without the key, and passes other paths on", async () => {
    const status = await (await fetch(`${appUrl}/api/cadence/status`)).text();
    expect(JSON.parse(status)).toEqual({ network: "preprod", configured: true, provider: "blockfrost" });
    expect(status).not.toContain("preprodTESTKEY");
    expect((await fetch(`${appUrl}/somewhere`)).status).toBe(404);
    const count = seen.length;
    expect((await fetch(`${appUrl}/api/preprod/accounts/stake_test1abc`)).status).toBe(404);
    expect(seen.length).toBe(count);
  });
});
