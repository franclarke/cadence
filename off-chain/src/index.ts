// Library entry point: the framework-agnostic core, importable from a backend
// or a browser frontend.
//
//   import { CadenceContract, ProtocolSettings } from "cadence-off-chain";
//
// Node-only helpers (environment, persisted deployments, wallet from a
// mnemonic) live behind the "cadence-off-chain/node" subpath so they never
// reach a browser bundle.
export * from "./cadence.js";
export * from "./settings.js";
export * from "./smart-wallet.js";
