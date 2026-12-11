/// <reference types="vitest/config" />
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

import { preprodProxyPlugin } from "./server/vite-plugin.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// The browser bundle imports the pure `cadence-off-chain` library (its root
// entry, never the `/node` subpath) from ../off-chain/dist, which
// `just frontend` builds first. Its own imports of Mesh are resolved from this
// package (dedupe), so the app and the library share one copy of each class.
//
// Chain access goes through the same-origin `/api/preprod` proxy that the dev
// and preview servers mount (server/). The provider key stays on the server:
// `envPrefix` is set to a prefix no key uses, so Vite never inlines a key such
// as VITE_BLOCKFROST_API_KEY into the client.
export default defineConfig({
  envPrefix: "CADENCE_PUBLIC_",
  plugins: [
    react(),
    nodePolyfills({
      include: ["buffer", "crypto", "stream", "events", "util", "process"],
      globals: { Buffer: true, process: true, global: true },
    }),
    preprodProxyPlugin(),
  ],
  resolve: {
    alias: {
      "cadence-off-chain": here("../off-chain/dist/index.js"),
      "@deployment/preprod.json": here("../off-chain/deployments/preprod.json"),
    },
    dedupe: ["@meshsdk/core", "@contracts-library/meshjs"],
  },
  server: {
    host: "localhost",
    port: 5173,
    strictPort: false,
    fs: { allow: [here("..")] },
  },
  preview: { host: "localhost", port: 4173 },
  build: {
    target: "es2022",
    sourcemap: false,
    chunkSizeWarningLimit: 8000,
  },
  test: {
    include: ["src/**/*.test.ts", "server/**/*.test.ts"],
    environment: "node",
  },
});
