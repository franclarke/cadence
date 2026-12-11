import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

import { deserializeAddress, MeshWallet, TxBuilder, type UTxO, validity } from "@meshsdk/core";
import type { Credential, VestedAsset, WalletConfig } from "@contracts-library/meshjs";

import { CadenceContract, hasBundledBlueprint, type ScheduleInput, validateScheduleInput } from "./cadence.js";
import {
  type ChainProvider,
  createProvider,
  type Deployment,
  deploymentFile,
  loadDeployment,
  loadEnv,
  type ReadOnlyEnv,
  saveDeployment,
  waitForTx,
  writeDeploymentJson,
} from "./node.js";
import {
  chainTime,
  decodeSettings,
  findSettingsUtxo,
  isNotFoundError,
  launchSettings,
  type SettingsDeployment,
  settingsRefFor,
} from "./settings.js";
import {
  decodeWalletConfig,
  findWalletUtxo,
  isStakeScriptRegistered,
  launchSmartWallet,
  launchWalletConfig,
  quorumAuthorizerParts,
  quorumGovernanceCredential,
  registerGovernanceScript,
  smartWalletScripts,
  walletConfigRef,
} from "./smart-wallet.js";
import {
  type CheckpointChain,
  type CheckpointStore,
  runCheckpointedStep,
  type StepBuild,
  type StepRecord,
  type TxChainStatus,
} from "./tx-checkpoint.js";

// `preprod-demo`: the Phase 3 public installation on Preprod, one resumable
// command. In order, each step one transaction:
//
//   settings      Cadence Settings: unpaused, 2 ADA per schedule, treasury = primary
//   governance    RegisterCredential of the 2-of-3 governance native script
//   walletConfig  WalletConfig {members A,B,C, threshold 2}, governed by that script
//   smartWallet   Smart Wallet (admin = governance), registering fee_cap + quorum_auth
//   batch         a certified batch of 3 schedules (organizational locker = quorum_auth)
//   claim         the beneficiary claims part of the "ready-to-claim" schedule
//   revoke        a 2-of-3 quorum_auth revoke of the contributor schedule: its vested,
//                 unclaimed share stays frozen in the continuation, the rest is refunded
//
// Runs on Preprod only (no devnet, no other network) and checks the provider
// before anything is built. Every transaction expires (validity upper bound),
// and runCheckpointedStep checkpoints it before and after submission, so a
// re-run resumes without ever creating a duplicate. An existing installation
// in deployments/preprod.json is validated on chain and reused, never replaced.
//
// The three quorum members are one demo operator's keys, derived from the one
// MNEMONIC by CIP-1852 account index (m/1852'/1815'/{0,1,2}'/0/0). Account 0 is
// the funded primary wallet (payer, batch creator, beneficiary, member A);
// members B and C only sign. This shows the 2-of-3 mechanics, not
// independent custody. Only public data (hashes, refs, statuses) is written.

export const PREPROD = { networkMagic: 1, systemStart: 1654041600 } as const;
export const DEMO_FEE_LOVELACE = 2_000_000n;
export const DEMO_THRESHOLD = 2;
/** CIP-1852 account indexes of members A, B, C. A (0) is the primary, funded wallet. */
export const DEMO_MEMBER_ACCOUNTS = [0, 1, 2] as const;
/** How long a launch, batch or claim transaction stays valid. */
export const DEMO_TTL_MS = 10 * 60_000;
/** A revoke's upper bound is also its "now" for the pro-rata split: keep it short. */
export const DEMO_REVOKE_TTL_MS = 5 * 60_000;
/** Max indexer lag accepted before anything is submitted. */
export const MAX_TIP_AGE_MS = 10 * 60_000;
export const STEPS = ["settings", "governance", "walletConfig", "smartWallet", "batch", "claim", "revoke"] as const;
export type StepName = (typeof STEPS)[number];

const DAY = 86_400_000;
const ADA = 1_000_000n;

export const EXPLORERS = {
  cardanoscanTx: "https://preprod.cardanoscan.io/transaction/",
  cexplorerTx: "https://preprod.cexplorer.io/tx/",
} as const;

export type DemoMember = { role: "A" | "B" | "C"; derivation: string; keyHash: string };

export type DemoSchedule = {
  label: string;
  ref: string;
  beneficiary: Credential;
  locker: Credential;
  revoker: Credential | null;
  startTime: number;
  cliffTime: number;
  endTime: number;
  recoveryTime: number;
  vesting: { unit: string; total: string }[];
};

/** The public record of the Preprod installation, saved in deployments/preprod.json. */
export type PreprodDemoRecord = {
  version: 1;
  network: "preprod";
  explorers: typeof EXPLORERS;
  operator: {
    note: string;
    primaryAddress: string;
    members: DemoMember[];
    threshold: number;
  };
  scripts: Record<string, string>;
  steps: Partial<Record<StepName, StepRecord>>;
  walletConfig?: { deployment: SettingsDeployment; config: WalletConfig; governanceCredential: Credential };
  batch?: { batchId: string; txHash: string; receiptRef: string; schedules: DemoSchedule[] };
  claim?: { scheduleRef: string; validFrom: number; claimedLovelace: string; continuationRef: string | null };
  revoke?: {
    scheduleRef: string;
    upperNow: number;
    signers: string[];
    frozenRef: string | null;
    frozenVesting: { unit: string; total: string }[];
    refundAddress: string;
    refund: Record<string, string>;
  };
};

// ------------------------------------------------------------- pure guards

/** Refuse anything but Preprod through a public indexer: no devnet, no other network. */
export function assertPreprodTarget(env: ReadOnlyEnv): void {
  if (env.provider.kind === "yaci") {
    throw new Error("preprod-demo runs on Preprod only: INDEXER_URL is set (a local devnet). Clear it in ../.env.");
  }
  if (env.network !== "preprod" || env.networkId !== 0) {
    throw new Error(`preprod-demo runs on Preprod only: CARDANO_NETWORK is "${env.network}".`);
  }
  const p = env.provider;
  if ("url" in p) {
    if (!/^https:\/\/[^/.]+\.cardano-preprod\.blockfrost-m1\.demeter\.run\/api\/v0$/.test(p.url)) {
      throw new Error("preprod-demo runs on Preprod only: the Demeter endpoint is not a cardano-preprod one.");
    }
  } else if (!/^preprod[A-Za-z0-9]+$/.test(p.projectId)) {
    throw new Error("preprod-demo runs on Preprod only: BLOCKFROST_API_KEY is not a preprod project id.");
  }
}

/** The indexer's `genesis` must be Preprod's (network magic 1, its system start). */
export function assertPreprodGenesis(genesis: unknown): void {
  const g = genesis as { network_magic?: unknown; system_start?: unknown } | null;
  if (g?.network_magic !== PREPROD.networkMagic || g?.system_start !== PREPROD.systemStart) {
    throw new Error(
      `The provider is not on Preprod (network_magic ${String(g?.network_magic)}, ` +
        `system_start ${String(g?.system_start)}); expected ${PREPROD.networkMagic} / ${PREPROD.systemStart}.`,
    );
  }
}

/** The indexer must be following the chain: its latest block no older than `maxAgeMs`. */
export function assertFreshTip(tip: number, now: number, maxAgeMs = MAX_TIP_AGE_MS): void {
  if (!(Number.isFinite(tip) && now - tip <= maxAgeMs)) {
    throw new Error(`The provider's latest block is ${Math.round((now - tip) / 1000)} s old; it is not in sync.`);
  }
}

const ada = (total: bigint): VestedAsset => ({ policyId: "", assetName: "", total });

/**
 * The public demo batch, anchored at chain time `t`. Start dates are backdated
 * (batch_cert ties no time to the mint), so the contributor and ready-to-claim
 * cliffs have passed and the claim and the revoke run at once, with no clock
 * advance; recovery is far away, so nothing can be cancelled for months.
 *
 *   [0] investor        irrevocable, cliff in 30 days, 10 ADA
 *   [1] contributor     revocable by the quorum, 1/3 vested now, 30 ADA (revoke target)
 *   [2] ready-to-claim  revocable by the quorum, past its cliff, 20 ADA (claim target)
 */
export function demoSchedules(
  t: number,
  roles: { beneficiary: Credential; quorum: Credential },
): (ScheduleInput & { label: string })[] {
  const base = { beneficiary: roles.beneficiary, locker: roles.quorum };
  return [
    {
      ...base,
      label: "investor-cliff-irrevocable",
      revoker: null,
      startTime: t,
      cliffTime: t + 30 * DAY,
      endTime: t + 365 * DAY,
      recoveryTime: t + 395 * DAY,
      vesting: [ada(10n * ADA)],
    },
    {
      ...base,
      label: "contributor-revocable",
      revoker: roles.quorum,
      startTime: t - 60 * DAY,
      cliffTime: t - 30 * DAY,
      endTime: t + 120 * DAY,
      recoveryTime: t + 150 * DAY,
      vesting: [ada(30n * ADA)],
    },
    {
      ...base,
      label: "ready-to-claim",
      revoker: roles.quorum,
      startTime: t - 30 * DAY,
      cliffTime: t - 7 * DAY,
      endTime: t + 60 * DAY,
      recoveryTime: t + 90 * DAY,
      vesting: [ada(20n * ADA)],
    },
  ];
}

/** Lovelace the primary wallet needs for the steps still to run (locked + deposits + fees). */
export function requiredLovelace(steps: Partial<Record<StepName, StepRecord>>): bigint {
  const done = (s: StepName) => steps[s]?.status === "confirmed";
  const cost: Record<StepName, bigint> = {
    settings: 6n * ADA, // 3 ADA locked with the NFT + fee
    governance: 3n * ADA, // 2 ADA deposit + fee
    walletConfig: 6n * ADA,
    smartWallet: 10n * ADA, // 2 deposits + wallet UTxO + fee
    batch: 75n * ADA, // 60 ADA locked + 6 ADA fee + receipt + tx fee
    claim: 3n * ADA,
    revoke: 4n * ADA,
  };
  return STEPS.filter((s) => !done(s)).reduce((sum, s) => sum + cost[s], 0n) + (done("batch") ? 0n : 10n * ADA);
}

export const refOf = (u: { txHash: string; outputIndex: number }) => `${u.txHash}#${u.outputIndex}`;

const sameCredential = (a: Credential | undefined, b: Credential | undefined) =>
  a !== undefined && b !== undefined && a.kind === b.kind && a.hash === b.hash;

const toStrings = (value: Record<string, bigint>) =>
  Object.fromEntries(Object.entries(value).map(([k, v]) => [k, v.toString()]));

const unitsOf = (bundle: VestedAsset[]) =>
  bundle.map((a) => ({ unit: a.policyId === "" ? "lovelace" : a.policyId + a.assetName, total: a.total.toString() }));

// ------------------------------------------------------------ demo members

export type DemoWallet = DemoMember & { wallet: MeshWallet; address: string; accountIndex: number };

/**
 * Members A, B, C: one mnemonic, CIP-1852 accounts 0, 1, 2 (key index 0).
 * Pure key derivation; `provider` only lets the wallets read UTxOs and submit.
 */
export async function deriveDemoMembers(words: string[], provider?: ChainProvider): Promise<DemoWallet[]> {
  const roles = ["A", "B", "C"] as const;
  return Promise.all(
    DEMO_MEMBER_ACCOUNTS.map(async (accountIndex, i) => {
      const wallet = new MeshWallet({
        networkId: 0,
        ...(provider ? { fetcher: provider, submitter: provider } : {}),
        key: { type: "mnemonic", words },
        accountIndex,
        keyIndex: 0,
      });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      return {
        role: roles[i]!,
        derivation: `m/1852'/1815'/${accountIndex}'/0/0`,
        keyHash: deserializeAddress(address).pubKeyHash,
        wallet,
        address,
        accountIndex,
      };
    }),
  );
}

// -------------------------------------------------------------- the command

type Ctx = {
  provider: ChainProvider;
  path: string;
  pendingPath: string;
  deployment: Partial<Deployment> & { preprodDemo: PreprodDemoRecord };
  pending: Record<string, unknown>;
  members: DemoWallet[];
  log: (line: string) => void;
};

/** Run (or resume) the whole Preprod installation. */
export async function runPreprodDemo(log: (line: string) => void = console.log): Promise<void> {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
  }
  const loaded = loadEnv();
  if (!loaded.ok) throw new Error(`Missing configuration: ${loaded.missing.join(", ")}. See .env.example.`);
  const env = loaded.env;
  assertPreprodTarget(env);
  const provider = createProvider(env.provider);
  assertPreprodGenesis(await provider.get("genesis"));
  assertFreshTip(await chainTime(provider), Date.now());

  const members = await deriveDemoMembers(env.mnemonic, provider);
  const primary = members[0]!;
  if (!primary.address.startsWith("addr_test1")) throw new Error("The primary wallet is not a testnet address");
  if (new Set(members.map((m) => m.keyHash)).size !== members.length) {
    throw new Error("The derived member keys are not distinct");
  }

  const path = deploymentFile(env);
  mkdirSync(dirname(path), { recursive: true });
  const lockPath = path.replace(/\.json$/, ".lock");
  let lock: number;
  try {
    lock = openSync(lockPath, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`${lockPath} exists: another preprod-demo run is active (delete it if that run is gone).`);
  }
  try {
    const pendingPath = path.replace(/\.json$/, ".pending.json");
    const loadedDeployment = loadDeployment(path);
    const record = loadedDeployment?.preprodDemo ?? newRecord(primary.address, members);
    const ctx: Ctx = {
      provider,
      path,
      pendingPath,
      deployment: { ...(loadedDeployment ?? {}), preprodDemo: record },
      pending: existsSync(pendingPath) ? (JSON.parse(readFileSync(pendingPath, "utf-8")) as Record<string, unknown>) : {},
      members,
      log,
    };
    await validateExisting(ctx);
    await runSteps(ctx);
    printSummary(ctx);
  } finally {
    closeSync(lock);
    unlinkSync(lockPath);
  }
}

function newRecord(primaryAddress: string, members: DemoWallet[]): PreprodDemoRecord {
  return {
    version: 1,
    network: "preprod",
    explorers: EXPLORERS,
    operator: {
      note:
        "Demo operator: members A, B and C are CIP-1852 accounts 0, 1, 2 of one Preprod test mnemonic " +
        "(A is the funded primary wallet). They show the 2-of-3 mechanics, not independent custody.",
      primaryAddress,
      members: members.map(({ role, derivation, keyHash }) => ({ role, derivation, keyHash })),
      threshold: DEMO_THRESHOLD,
    },
    scripts: {},
    steps: {},
  };
}

function persist(ctx: Ctx): void {
  if (ctx.deployment.settings !== undefined) saveDeployment(ctx.deployment as Deployment, ctx.path);
}

function persistPending(ctx: Ctx): void {
  if (Object.keys(ctx.pending).length > 0) {
    writeDeploymentJson(ctx.pendingPath, ctx.pending);
  } else if (existsSync(ctx.pendingPath)) {
    rmSync(ctx.pendingPath);
  }
}

function store(ctx: Ctx): CheckpointStore {
  const steps = ctx.deployment.preprodDemo.steps as Record<string, StepRecord>;
  return {
    get: (step) => steps[step],
    set: (step, record) => {
      steps[step] = record;
      persist(ctx);
    },
    getPending: (step) => ctx.pending[step],
    setPending: (step, json) => {
      if (json === undefined) delete ctx.pending[step];
      else ctx.pending[step] = json;
      persistPending(ctx);
    },
  };
}

function chain(ctx: Ctx): CheckpointChain {
  const builder = new TxBuilder({ network: "preprod", provider: ctx.provider });
  return {
    txStatus: (txHash) => txStatus(ctx.provider, txHash),
    tip: async () => {
      const tip = await chainTime(ctx.provider);
      assertFreshTip(tip, Date.now());
      return tip;
    },
    restore: (json) => builder.restore(json as Parameters<TxBuilder["restore"]>[0]),
    settle: async (txHash) => {
      try {
        await waitForTx(ctx.provider, txHash, ctx.members[0]!.address, 90_000);
      } catch {
        ctx.log(`  (the address index has not listed ${txHash} yet; continuing)`);
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

async function txStatus(provider: ChainProvider, txHash: string): Promise<TxChainStatus> {
  try {
    const tx = (await provider.get(`txs/${txHash}`)) as { hash?: unknown; block?: unknown; valid_contract?: unknown };
    if (tx?.hash !== txHash || typeof tx.block !== "string" || typeof tx.valid_contract !== "boolean") {
      throw new Error(`Unexpected Preprod transaction response for ${txHash}`);
    }
    return tx.valid_contract ? "valid" : "invalid";
  } catch (error) {
    if (isNotFoundError(error)) return "absent";
    throw error;
  }
}

/** Sign with the payer (member A) and any extra members. */
async function signed<T extends { sign(o?: { signers: MeshWallet[] }): Promise<unknown> }>(
  built: T,
  extra: DemoWallet[] = [],
): Promise<T> {
  await built.sign();
  if (extra.length > 0) await built.sign({ signers: extra.map((m) => m.wallet) });
  return built;
}

const pending = (steps: PreprodDemoRecord["steps"], step: StepName) =>
  steps[step] !== undefined && steps[step]!.status !== "confirmed";

/**
 * Validate what deployments/preprod.json already names against the chain and
 * adopt or keep it; throw (never overwrite) when the chain disagrees.
 */
async function validateExisting(ctx: Ctx): Promise<void> {
  const { deployment, provider, members, log } = ctx;
  const demo = deployment.preprodDemo;
  const primary = members[0]!;
  const now = new Date().toISOString();
  const keep = `Not overwriting ${ctx.path}: move it aside to start a new installation.`;

  const recorded = demo.operator.members.map((m) => m.keyHash).join(",");
  if (recorded !== members.map((m) => m.keyHash).join(",")) {
    throw new Error(`${ctx.path} belongs to other member keys than this MNEMONIC derives. ${keep}`);
  }

  if (deployment.settings !== undefined && !pending(demo.steps, "settings")) {
    const owner = deployment.settings.auth ?? { kind: "key", hash: deployment.settings.authKeyHash };
    if (owner.kind !== "key" || owner.hash !== primary.keyHash) {
      throw new Error(`The Settings instance is owned by another credential. ${keep}`);
    }
    const ref = settingsRefFor(deployment.settings, 0);
    const utxo = await findSettingsUtxo(provider, ref);
    if (utxo === undefined) throw new Error(`The Settings instance (${ref.policyId}) is not on Preprod. ${keep}`);
    const { params } = decodeSettings(utxo.output.plutusData!, 0).state;
    if (params.paused || params.feePerScheduleLovelace !== DEMO_FEE_LOVELACE || params.treasuryAddress !== primary.address) {
      throw new Error(
        `The demo needs unpaused Settings, a fee of ${DEMO_FEE_LOVELACE} lovelace and the primary wallet as treasury. ${keep}`,
      );
    }
    if (demo.steps.settings === undefined) {
      demo.steps.settings = {
        status: "confirmed",
        txHash: null,
        validUntil: null,
        confirmedAt: now,
        note: `adopted an existing Settings instance, validated on chain (UTxO ${refOf(utxo.input)})`,
      };
      log(`✓ settings: adopted the existing instance ${ref.policyId}`);
    }
  }

  const walletConfig = demo.walletConfig;
  if (walletConfig !== undefined && !pending(demo.steps, "walletConfig")) {
    const expected = members.map((m) => m.keyHash);
    const utxo = await findSettingsUtxo(provider, walletConfigRef(walletConfig.deployment, 0));
    if (utxo === undefined) throw new Error(`The WalletConfig instance is not on Preprod. ${keep}`);
    const onChain = decodeWalletConfig(utxo.output.plutusData!);
    if (onChain.threshold !== DEMO_THRESHOLD || [...onChain.members].sort().join() !== [...expected].sort().join()) {
      throw new Error(`The WalletConfig on chain is not the demo's 2-of-3 of these members. ${keep}`);
    }
  }

  if (deployment.smartWallet !== undefined && !pending(demo.steps, "smartWallet")) {
    if (walletConfig === undefined) {
      throw new Error(`${ctx.path} names a Smart Wallet this command did not install. ${keep}`);
    }
    const scripts = smartWalletScripts(deployment.smartWallet, 0);
    if (!sameCredential(deployment.smartWallet.admin, walletConfig.governanceCredential)) {
      throw new Error(`The Smart Wallet admin is not the 2-of-3 governance credential. ${keep}`);
    }
    if ((await findWalletUtxo(provider, scripts)) === undefined) {
      throw new Error(`The Smart Wallet (${scripts.walletHash}) is not on Preprod. ${keep}`);
    }
    if ((await isStakeScriptRegistered(provider, scripts.quorumAuthHash, 0)) !== true) {
      throw new Error(`quorum_auth (${scripts.quorumAuthHash}) is not registered on Preprod. ${keep}`);
    }
  }

  for (const step of STEPS) {
    const rec = demo.steps[step];
    if (rec?.status !== "confirmed" || rec.txHash === null) continue;
    if ((await txStatus(provider, rec.txHash)) !== "valid") {
      throw new Error(`${step}: confirmed tx ${rec.txHash} is not a valid Preprod transaction. ${keep}`);
    }
  }
}

async function checkFunds(ctx: Ctx): Promise<void> {
  const need = requiredLovelace(ctx.deployment.preprodDemo.steps);
  if (need === 0n) return;
  const primary = ctx.members[0]!;
  const utxos = await ctx.provider.fetchAddressUTxOs(primary.address);
  const have = utxos.reduce(
    (s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0),
    0n,
  );
  if (have < need) {
    throw new Error(
      `The primary wallet ${primary.address} holds ${have / ADA} tADA; the remaining steps need about ` +
        `${need / ADA} tADA. Fund it (Preprod faucet) and re-run.`,
    );
  }
}

async function runSteps(ctx: Ctx): Promise<void> {
  const { provider, members, log } = ctx;
  const [primary, memberB] = members as [DemoWallet, DemoWallet, DemoWallet];
  const demo = ctx.deployment.preprodDemo;
  const checkpoints = store(ctx);
  const chainView = chain(ctx);
  const step = (name: StepName, build: () => Promise<StepBuild>) =>
    runCheckpointedStep(name, chainView, checkpoints, async () => {
      await checkFunds(ctx);
      return build();
    }, { log });
  const until = async (ttl = DEMO_TTL_MS) => (await chainTime(provider)) + ttl;
  const network = "preprod" as const;
  const wallet = primary.wallet;
  const config: WalletConfig = { members: members.map((m) => m.keyHash), threshold: DEMO_THRESHOLD };
  const signers = [primary.keyHash, memberB.keyHash];

  await step("settings", async () => {
    const launch = await launchSettings({
      provider,
      wallet,
      network,
      params: { paused: false, feePerScheduleLovelace: DEMO_FEE_LOVELACE, treasuryAddress: primary.address },
      applyDelay: 0,
      extraParts: [validity({ until: await until() })],
    });
    return {
      tx: await signed(launch.built),
      commit: () => {
        ctx.deployment.settings = launch.deployment;
      },
    };
  });
  const settingsRef = settingsRefFor(ctx.deployment.settings!, 0);
  const contract = new CadenceContract({ provider, network, wallet, settings: settingsRef });
  const { vestingHash, vestingAddress, certPolicyId } = contract.getScripts();
  Object.assign(demo.scripts, {
    settingsPolicyId: settingsRef.policyId,
    settingsAddress: settingsRef.address,
    vestingHash,
    vestingAddress,
    certPolicyId,
  });

  await step("governance", async () => {
    const reg = await registerGovernanceScript({
      provider,
      wallet,
      network,
      config,
      signers,
      extraParts: [validity({ until: await until() })],
    });
    if (reg.built === null) return { skip: `governance script ${reg.credential.hash} already registered` };
    return { tx: await signed(reg.built, [memberB]), commit: () => {} };
  });
  demo.scripts.governanceScriptHash = quorumGovernanceCredential(config).hash;

  await step("walletConfig", async () => {
    const launch = await launchWalletConfig({
      provider,
      wallet,
      network,
      config,
      signers,
      extraParts: [validity({ until: await until() })],
    });
    return {
      tx: await signed(launch.built, [memberB]),
      commit: () => {
        demo.walletConfig = { deployment: launch.deployment, config, governanceCredential: launch.governanceCredential };
      },
    };
  });

  await step("smartWallet", async () => {
    const launched = await launchSmartWallet({
      provider,
      wallet,
      network,
      config: demo.walletConfig!.deployment,
      governance: { config, signers },
      extraParts: [validity({ until: await until() })],
    });
    return {
      tx: await signed(launched.built, [memberB]),
      commit: () => {
        ctx.deployment.smartWallet = launched.deployment;
      },
    };
  });
  const sw = smartWalletScripts(ctx.deployment.smartWallet!, 0);
  Object.assign(demo.scripts, {
    walletConfigPolicyId: sw.configRef.policyId,
    walletHash: sw.walletHash,
    walletAddress: sw.walletAddress,
    feeCapHash: sw.feeCapHash,
    quorumAuthHash: sw.quorumAuthHash,
  });

  await step("batch", async () => {
    const t = contract.alignedTime(await chainTime(provider));
    const schedules = demoSchedules(t, {
      beneficiary: { kind: "key", hash: primary.keyHash },
      quorum: sw.credential,
    });
    for (const s of schedules) validateScheduleInput(s, vestingHash, certPolicyId);
    const created = await contract.createCertifiedBatch(schedules, {
      extraParts: [validity({ until: await until() })],
    });
    const outs = created.built.outputs.filter((o) => o.address === vestingAddress);
    const receipt = created.built.outputs.find((o) => o.label === "receipt");
    if (outs.length !== schedules.length || receipt === undefined) {
      throw new Error("The built batch does not have one vesting output per schedule plus a receipt");
    }
    const refs = schedules.map((s, index) => {
      const utxo = outs.find((o) => o.label === `schedule:${index}`);
      if (utxo === undefined) throw new Error(`The built batch is missing the output for ${s.label}`);
      return refOf(utxo);
    });
    return {
      tx: await signed(created.built),
      commit: () => {
        demo.batch = {
          batchId: created.batchId,
          txHash: created.built.txHash,
          receiptRef: refOf(receipt),
          schedules: schedules.map((s, i) => ({
            label: s.label,
            ref: refs[i]!,
            beneficiary: s.beneficiary,
            locker: s.locker,
            revoker: s.revoker,
            startTime: s.startTime,
            cliffTime: s.cliffTime,
            endTime: s.endTime,
            recoveryTime: s.recoveryTime,
            vesting: unitsOf(s.vesting),
          })),
        };
      },
    };
  });

  /** The schedule's UTxO, still unspent (the address index may lag the batch by a few blocks). */
  const liveSchedule = async (label: string): Promise<UTxO> => {
    const target = demo.batch!.schedules.find((s) => s.label === label)!;
    for (let i = 0; i < 24; i++) {
      const live = await contract.listSchedules(demo.batch!.batchId);
      const utxo = live.find(({ utxo }) => refOf(utxo.input) === target.ref)?.utxo;
      if (utxo !== undefined) return utxo;
      await new Promise((r) => setTimeout(r, 5000));
    }
    throw new Error(`Schedule ${target.ref} (${label}) is not unspent at the vesting address`);
  };

  await step("claim", async () => {
    const utxo = await liveSchedule("ready-to-claim");
    const { built, validFrom } = await contract.claimSchedule(utxo, { validUntil: await until() });
    const continuation = built.outputs.find((o) => o.label === "continuation");
    const inputLovelace = BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0);
    const kept = continuation?.value.lovelace ?? 0n;
    return {
      tx: await signed(built),
      commit: () => {
        demo.claim = {
          scheduleRef: refOf(utxo.input),
          validFrom,
          claimedLovelace: (inputLovelace - kept).toString(),
          continuationRef: continuation ? refOf(continuation) : null,
        };
      },
    };
  });

  await step("revoke", async () => {
    const utxo = await liveSchedule("contributor-revocable");
    const quorum = await quorumAuthorizerParts({
      fetcher: provider,
      configRef: sw.configRef,
      quorumScript: sw.quorumAuthScript,
      signers,
    });
    const revoke = await contract.revokeSchedule(utxo, {
      validUntil: await until(DEMO_REVOKE_TTL_MS),
      authorizer: quorum.authorizer,
      extraParts: quorum.extraParts,
      refundAddress: primary.address,
    });
    if (revoke.frozenVesting.length === 0) {
      throw new Error("The revoke would leave no frozen continuation: the demo expects a vested, unclaimed share");
    }
    const frozen = revoke.built.outputs.find((o) => o.label === "frozen");
    return {
      tx: await signed(revoke.built, [memberB]),
      commit: () => {
        demo.revoke = {
          scheduleRef: refOf(utxo.input),
          upperNow: revoke.upperNow,
          signers,
          frozenRef: frozen ? refOf(frozen) : null,
          frozenVesting: unitsOf(revoke.frozenVesting),
          refundAddress: primary.address,
          refund: toStrings(revoke.refund),
        };
      },
    };
  });
  persist(ctx);
}

function printSummary(ctx: Ctx): void {
  const demo = ctx.deployment.preprodDemo;
  ctx.log(`\nPreprod installation (${ctx.path}):`);
  for (const name of STEPS) {
    const rec = demo.steps[name];
    const link = rec?.txHash ? `${demo.explorers.cardanoscanTx}${rec.txHash}` : (rec?.note ?? "-");
    ctx.log(`  ${name.padEnd(13)} ${rec?.status ?? "missing"}  ${link}`);
  }
  if (demo.batch) ctx.log(`  batch id: ${demo.batch.batchId}`);
  if (demo.revoke) {
    ctx.log(
      `  revoke: frozen ${JSON.stringify(demo.revoke.frozenVesting)} at ${demo.revoke.frozenRef}, ` +
        `refund ${JSON.stringify(demo.revoke.refund)}`,
    );
  }
}

/** One line per recorded step, for `status`. Pure. */
export function describeDemo(demo: PreprodDemoRecord): string[] {
  const lines = STEPS.map((name) => {
    const rec = demo.steps[name];
    const tail = rec?.txHash ? `${demo.explorers.cardanoscanTx}${rec.txHash}` : (rec?.note ?? "");
    return `  ${name.padEnd(13)} ${(rec?.status ?? "-").padEnd(9)} ${tail}`.trimEnd();
  });
  if (demo.batch) lines.push(`  batch id:     ${demo.batch.batchId}`);
  return lines;
}
