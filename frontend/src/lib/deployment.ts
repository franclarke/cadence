import record from "@deployment/preprod.json";
import type { Credential } from "@contracts-library/meshjs";
import type { SettingsDeployment } from "cadence-off-chain";

// The committed public record of the Preprod installation
// (../off-chain/deployments/preprod.json, written by `preprod-demo`). It only
// says where to look: every claim the UI makes about it is checked live.

type Step = { status: string; txHash: string };
type RecordedSchedule = {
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

export type PreprodRecord = {
  settings: SettingsDeployment;
  preprodDemo: {
    network: "preprod";
    explorers: { cardanoscanTx: string; cexplorerTx: string };
    operator: { note: string; primaryAddress: string; members: { role: string; derivation: string; keyHash: string }[]; threshold: number };
    scripts: Record<string, string>;
    steps: Record<string, Step>;
    walletConfig: { deployment: SettingsDeployment; config: { members: string[]; threshold: number } };
    batch: { batchId: string; txHash: string; receiptRef: string; schedules: RecordedSchedule[] };
    claim: { scheduleRef: string; claimedLovelace: string; continuationRef: string | null };
    revoke: {
      scheduleRef: string;
      upperNow: number;
      frozenRef: string | null;
      frozenVesting: { unit: string; total: string }[];
      refundAddress: string;
      refund: Record<string, string>;
    };
  };
};

export const deployment = record as unknown as PreprodRecord;
export const demo = deployment.preprodDemo;
export const DEMO_BATCH_ID = demo.batch.batchId;

/** The demo steps in the order `preprod-demo` ran them, with what each did. */
export const DEMO_STEPS: { key: string; title: string }[] = [
  { key: "settings", title: "Cadence Settings launched (2 ADA per schedule)" },
  { key: "governance", title: "2-of-3 governance script registered" },
  { key: "walletConfig", title: "WalletConfig launched (3 members, threshold 2)" },
  { key: "smartWallet", title: "Smart Wallet launched; quorum_auth registered" },
  { key: "batch", title: "Certified batch of 3 schedules created" },
  { key: "claim", title: "Beneficiary claimed the vested part of ready-to-claim" },
  { key: "revoke", title: "2-of-3 quorum revoked contributor-revocable" },
];

/** Human labels the demo gave its schedules, keyed by origin out ref. */
export const demoLabels: Record<string, string> = Object.fromEntries(
  demo.batch.schedules.map((s) => [s.ref, s.label]),
);

export const REPO_URL = "https://github.com/franclarke/cadence";
export const repoFile = (path: string) => `${REPO_URL}/blob/main/${path}`;
export const ISSUE_93_URL = "https://github.com/input-output-hk/contracts-library/issues/93";

export const txUrl = (hash: string) => `${demo.explorers.cexplorerTx}${hash}`;
export const txUrlAlt = (hash: string) => `${demo.explorers.cardanoscanTx}${hash}`;
export const addressUrl = (address: string) => `https://preprod.cardanoscan.io/address/${address}`;
export const tokenUrl = (unit: string) => `https://preprod.cardanoscan.io/token/${unit}`;
