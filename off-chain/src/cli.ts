import { readFileSync } from "node:fs";

import { deserializeAddress, type UTxO } from "@meshsdk/core";
import type { Credential, VestedAsset } from "@contracts-library/meshjs";

import { chunkSchedules, getBundledValidators, hasBundledBlueprint, type ScheduleInput } from "./cadence.js";
import {
  type CadenceEnv,
  createCadenceFromEnv,
  createReadOnlyCadence,
  createWalletFromEnv,
  deploymentFile,
  loadDeployment,
  loadEnv,
  loadReadOnlyEnv,
  type ReadOnlyEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { describeDemo, runPreprodDemo } from "./preprod-demo.js";
import { type CadenceParams, decodeSettings, findSettingsUtxo, launchSettings } from "./settings.js";

// Runnable entry point for the off-chain Justfile recipes. It submits real
// transactions when the blueprint is bundled and the environment is complete,
// and degrades to guidance otherwise. `status` and `lineage` only read the
// chain: they need a connection (INDEXER_URL, DEMETER_API_KEY or
// BLOCKFROST_API_KEY) but no MNEMONIC. The deployment lives in
// deployments/<network>.json (deployments/devnet.json on a local devnet).
//
//   npx tsx src/cli.ts status
//   npx tsx src/cli.ts settings-init [feeAda] [treasuryAddress] [applyDelayMs]
//   npx tsx src/cli.ts pause | unpause
//   npx tsx src/cli.ts create-batch <schedules.json>
//   npx tsx src/cli.ts claim | revoke | cancel <txHash#index>
//   npx tsx src/cli.ts lineage <batchId>
//   npx tsx src/cli.ts preprod-demo      (Preprod only; resumable, see docs/PREPROD.md)

const USAGE =
  "Use: status | settings-init [feeAda] [treasury] [delayMs] | pause | unpause | " +
  "create-batch <schedules.json> | claim|revoke|cancel <txHash#index> | lineage <batchId> | preprod-demo";

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
    return;
  }
  const { vesting, batchCert, quorumAuth } = getBundledValidators();
  console.log("Bundled on-chain blueprint:");
  console.log(`  cadence_vesting (spend):            ${vesting.length / 2} bytes`);
  console.log(`  batch_cert      (mint):             ${batchCert.length / 2} bytes`);
  console.log(`  quorum_auth     (withdraw+publish): ${quorumAuth.length / 2} bytes`);

  const env = loadReadOnlyEnv();
  if (!env.ok) {
    console.log("To read the chain, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  if (!(process.env.MNEMONIC ?? "").trim()) {
    console.log("Read-only: set MNEMONIC to submit transactions (see .env.example).");
  }
  const path = deploymentFile(env.env);
  const deployment = loadDeployment(path);
  if (deployment === null) {
    console.log(`Connection ready. No Settings instance in ${path} yet: \`just settings-init\`.`);
    return;
  }
  const { contract, settingsRef, provider } = await createReadOnlyCadence({
    env: env.env,
    deployment: deployment.settings,
  });
  const { vestingAddress, vestingHash, certPolicyId } = contract.getScripts();
  console.log(`Deployment (${path}):`);
  console.log(`  vesting hash:    ${vestingHash}`);
  console.log(`  vesting address: ${vestingAddress}`);
  console.log(`  cert policy:     ${certPolicyId}`);
  try {
    const utxo = await findSettingsUtxo(provider, settingsRef);
    if (utxo === undefined) throw new Error(`Settings UTxO not found at ${settingsRef.address}.`);
    const { params, pending } = decodeSettings(utxo.output.plutusData!, env.env.networkId).state;
    console.log(`Settings: ${describe(params)}`);
    if (pending) {
      console.log(`  pending: ${describe(pending.params)} (apply after ${new Date(pending.applyAfter).toISOString()})`);
    }
  } catch (err) {
    console.log(redactCredentials(err instanceof Error ? err.message : String(err)));
  }
  if (deployment.preprodDemo) {
    console.log("Preprod installation (preprod-demo):");
    for (const line of describeDemo(deployment.preprodDemo)) console.log(line);
  }
}

const describe = (p: CadenceParams) =>
  `paused = ${p.paused}, fee = ${p.feePerScheduleLovelace} lovelace/schedule, treasury = ${p.treasuryAddress}`;

function requireEnv(): CadenceEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
  }
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing configuration: ${env.missing.join(", ")}. See .env.example.`);
  return env.env;
}

function requireDeployment(env: ReadOnlyEnv) {
  const path = deploymentFile(env);
  const deployment = loadDeployment(path);
  if (deployment === null) {
    throw new Error(`No Settings instance (${path} missing). Run \`just settings-init\` first.`);
  }
  return deployment;
}

async function connect() {
  const env = requireEnv();
  return createCadenceFromEnv({ env, deployment: requireDeployment(env).settings });
}

async function settingsInit(feeAda: string, treasury: string | undefined, applyDelay: number) {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  const params: CadenceParams = {
    paused: false,
    feePerScheduleLovelace: BigInt(Math.round(Number(feeAda) * 1_000_000)),
    treasuryAddress: treasury ?? address,
  };
  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    params,
    applyDelay,
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  const path = deploymentFile(env);
  saveDeployment({ settings: deployment }, path);
  console.log(`Settings launched: ${describe(params)}`);
  console.log(`  tx: ${built.txHash}`);
  console.log(`  saved to ${path}`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const state = await settings.read();
  if (state.params.paused === paused && state.pending === null) {
    console.log(`Already paused = ${paused}; nothing to do.`);
    return;
  }
  let applyAfter: number;
  if (state.pending?.params.paused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`paused = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    console.log(`Proposed paused = ${paused}.\n  tx: ${proposal.built.txHash}`);
    await waitForTx(provider, proposal.built.txHash, address);
    applyAfter = proposal.applyAfter;
  }
  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);
  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  await waitForTx(provider, apply.txHash, address);
  console.log(`Applied: paused = ${paused}.\n  tx: ${apply.txHash}`);
}

/** A credential from `{kind, hash}` or a bech32 address (its payment part). */
function credential(value: unknown): Credential {
  if (typeof value === "string") {
    const { pubKeyHash, scriptHash } = deserializeAddress(value);
    return scriptHash ? { kind: "script", hash: scriptHash } : { kind: "key", hash: pubKeyHash };
  }
  const c = value as Credential;
  if ((c?.kind === "key" || c?.kind === "script") && typeof c.hash === "string") return c;
  throw new Error(`Not a credential: ${JSON.stringify(value)}`);
}

const time = (value: unknown) => (typeof value === "number" ? value : Date.parse(String(value)));

/**
 * Schedules file: a JSON array of
 * `{ beneficiary, locker, revoker?, startTime, cliffTime, endTime, recoveryTime,
 *    vesting: [{ unit: "lovelace" | policyId+assetName, total: "<integer>" }] }`,
 * credentials as bech32 addresses or `{ kind, hash }`, times as POSIX ms or ISO.
 */
function readSchedules(path: string): ScheduleInput[] {
  const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>[];
  return raw.map((s) => ({
    beneficiary: credential(s.beneficiary),
    locker: credential(s.locker),
    revoker: s.revoker === undefined || s.revoker === null ? null : credential(s.revoker),
    startTime: time(s.startTime),
    cliffTime: time(s.cliffTime),
    endTime: time(s.endTime),
    recoveryTime: time(s.recoveryTime),
    vesting: (s.vesting as { unit: string; total: string | number }[]).map(
      (a): VestedAsset => ({
        policyId: a.unit === "lovelace" ? "" : a.unit.slice(0, 56),
        assetName: a.unit === "lovelace" ? "" : a.unit.slice(56),
        total: BigInt(a.total),
      }),
    ),
  }));
}

async function createBatch(path: string): Promise<void> {
  const schedules = readSchedules(path);
  if (schedules.length === 0) throw new Error("A batch needs at least one schedule");
  const { contract, wallet, provider } = await connect();
  const address = await wallet.getChangeAddress();
  // One certified batch per chunk (spec §8: 20 schedules per transaction),
  // each built after the previous one is on chain so it sees fresh UTxOs.
  const batches = chunkSchedules(schedules);
  for (const [i, schedules] of batches.entries()) {
    const progress = batches.length > 1 ? `[${i + 1}/${batches.length}] ` : "";
    const { built, batchId, requiredFeeLovelace, paidFeeLovelace } = await contract.createCertifiedBatch(schedules);
    await built.sign();
    await built.submit();
    await waitForTx(provider, built.txHash, address);
    console.log(`${progress}Certified batch ${batchId} (${schedules.length} schedules)`);
    console.log(
      `  tx: ${built.txHash} (${built.tx.length / 2} bytes, treasury fee ${paidFeeLovelace} lovelace, ${requiredFeeLovelace} required)`,
    );
  }
}

async function scheduleUtxo(provider: { fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> }, ref: string) {
  const [txHash, index] = ref.split("#");
  const utxo = (await provider.fetchUTxOs(txHash!)).find((u) => u.input.outputIndex === Number(index));
  if (!utxo) throw new Error(`UTxO ${ref} not found`);
  return utxo;
}

async function spendSchedule(action: "claim" | "revoke" | "cancel", ref: string): Promise<void> {
  const { contract, wallet, provider } = await connect();
  const utxo = await scheduleUtxo(provider, ref);
  const { built } =
    action === "claim"
      ? await contract.claimSchedule(utxo)
      : action === "revoke"
        ? await contract.revokeSchedule(utxo)
        : await contract.cancelSchedule(utxo);
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
  console.log(`${action} submitted.\n  tx: ${built.txHash}`);
}

async function lineage(batchId: string): Promise<void> {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
  }
  const env = loadReadOnlyEnv();
  if (!env.ok) throw new Error(`Missing configuration: ${env.missing.join(", ")}. See .env.example.`);
  const { contract } = await createReadOnlyCadence({
    env: env.env,
    deployment: requireDeployment(env.env).settings,
  });
  const result = await contract.fetchBatchLineage(batchId);
  console.log(JSON.stringify(result, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const needArg = (n: number) => {
    if (args.length < n) throw new Error(`${command}: missing argument. ${USAGE}`);
  };
  switch (command) {
    case undefined:
    case "status":
      return printStatus();
    case "settings-init": {
      const delay = Number(args[2] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) throw new Error("applyDelayMs must be a whole number");
      return settingsInit(args[0] ?? "2", args[1] || undefined, delay);
    }
    case "pause":
      return setPaused(true);
    case "unpause":
      return setPaused(false);
    case "create-batch":
      needArg(1);
      return createBatch(args[0]!);
    case "claim":
    case "revoke":
    case "cancel":
      needArg(1);
      return spendSchedule(command, args[0]!);
    case "lineage":
      needArg(1);
      return lineage(args[0]!);
    case "preprod-demo":
      return runPreprodDemo((line) => console.log(redactCredentials(line)));
    default:
      throw new Error(`Unknown command "${command}". ${USAGE}`);
  }
}

function redactCredentials(message: string): string {
  const secrets = [process.env.DEMETER_API_KEY, process.env.BLOCKFROST_API_KEY, process.env.MNEMONIC];
  for (const secret of secrets) {
    const value = secret?.trim();
    if (value) message = message.split(value).join("[redacted]");
  }
  return message;
}

main().catch((err) => {
  console.error(redactCredentials(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
