import { deserializeAddress, MeshWallet } from "@meshsdk/core";
import { vestedQuantity } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { computeFrozenBundle, validateScheduleInput } from "./cadence.js";
import type { ReadOnlyEnv } from "./node.js";
import {
  assertFreshTip,
  assertPreprodGenesis,
  assertPreprodTarget,
  DEMO_MEMBER_ACCOUNTS,
  DEMO_REVOKE_TTL_MS,
  DEMO_TTL_MS,
  deriveDemoMembers,
  describeDemo,
  demoSchedules,
  EXPLORERS,
  type PreprodDemoRecord,
  requiredLovelace,
} from "./preprod-demo.js";

const ADA = 1_000_000n;
const DAY = 86_400_000;
const KEY = "aa".repeat(28);
const QUORUM = { kind: "script" as const, hash: "bb".repeat(28) };

const env = (over: Partial<ReadOnlyEnv>): ReadOnlyEnv => ({
  network: "preprod",
  networkId: 0,
  provider: { kind: "blockfrost", projectId: "preprodAbC123" },
  ...over,
});

describe("Preprod-only guards", () => {
  it("accepts a preprod Blockfrost project id or a cardano-preprod Demeter endpoint", () => {
    expect(() => assertPreprodTarget(env({}))).not.toThrow();
    expect(() =>
      assertPreprodTarget(
        env({ provider: { kind: "blockfrost", url: "https://dmtr123.cardano-preprod.blockfrost-m1.demeter.run/api/v0" } }),
      ),
    ).not.toThrow();
  });

  it("refuses a local devnet, another network and keys or endpoints of another network", () => {
    expect(() => assertPreprodTarget(env({ provider: { kind: "yaci", url: "http://localhost:8080/api/v1" } }))).toThrow(
      /INDEXER_URL/,
    );
    expect(() => assertPreprodTarget(env({ network: "preview" }))).toThrow(/CARDANO_NETWORK/);
    expect(() => assertPreprodTarget(env({ network: "mainnet", networkId: 1 }))).toThrow(/CARDANO_NETWORK/);
    expect(() => assertPreprodTarget(env({ provider: { kind: "blockfrost", projectId: "previewAbC" } }))).toThrow(
      /BLOCKFROST_API_KEY/,
    );
    expect(() => assertPreprodTarget(env({ provider: { kind: "blockfrost", projectId: "mainnetAbC" } }))).toThrow(
      /BLOCKFROST_API_KEY/,
    );
    expect(() =>
      assertPreprodTarget(
        env({ provider: { kind: "blockfrost", url: "https://dmtr123.cardano-mainnet.blockfrost-m1.demeter.run/api/v0" } }),
      ),
    ).toThrow(/Demeter/);
    expect(() =>
      assertPreprodTarget(env({ provider: { kind: "blockfrost", url: "https://evil.example/cardano-preprod.blockfrost-m1.demeter.run/api/v0" } })),
    ).toThrow(/Demeter/);
  });

  it("checks the provider's genesis is Preprod's", () => {
    expect(() => assertPreprodGenesis({ network_magic: 1, system_start: 1654041600 })).not.toThrow();
    expect(() => assertPreprodGenesis({ network_magic: 2, system_start: 1666656000 })).toThrow(/not on Preprod/);
    expect(() => assertPreprodGenesis({ network_magic: 764824073, system_start: 1506203091 })).toThrow(/not on Preprod/);
    expect(() => assertPreprodGenesis({ network_magic: 42 })).toThrow(/not on Preprod/);
    expect(() => assertPreprodGenesis(null)).toThrow(/not on Preprod/);
  });

  it("refuses an indexer that is not following the chain", () => {
    const now = 1_765_000_000_000;
    expect(() => assertFreshTip(now - 60_000, now)).not.toThrow();
    expect(() => assertFreshTip(now - 3_600_000, now)).toThrow(/not in sync/);
    expect(() => assertFreshTip(Number.NaN, now)).toThrow(/not in sync/);
  });
});

describe("demo members", () => {
  it("derives three distinct, stable keys from one mnemonic; member A is the default (primary) account", async () => {
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const members = await deriveDemoMembers(words);
    expect(members.map((m) => m.accountIndex)).toEqual([...DEMO_MEMBER_ACCOUNTS]);
    expect(new Set(members.map((m) => m.keyHash)).size).toBe(3);
    expect(members.map((m) => m.derivation)).toEqual([
      "m/1852'/1815'/0'/0/0",
      "m/1852'/1815'/1'/0/0",
      "m/1852'/1815'/2'/0/0",
    ]);
    for (const m of members) expect(m.address.startsWith("addr_test1")).toBe(true);

    const primary = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
    await primary.init();
    expect(deserializeAddress(await primary.getChangeAddress()).pubKeyHash).toBe(members[0]!.keyHash);

    const again = await deriveDemoMembers(words);
    expect(again.map((m) => m.keyHash)).toEqual(members.map((m) => m.keyHash));
  });
});

describe("demo schedules", () => {
  const t = 1_765_000_000_000;
  const schedules = demoSchedules(t, { beneficiary: { kind: "key", hash: KEY }, quorum: QUORUM });
  const [investor, contributor, ready] = schedules as [typeof schedules[0], typeof schedules[0], typeof schedules[0]];

  it("passes batch_cert's client-side checks, with the quorum as organizational locker", () => {
    for (const s of schedules) validateScheduleInput(s, "cc".repeat(28), "dd".repeat(28));
    for (const s of schedules) expect(s.locker).toEqual(QUORUM);
    expect(investor.revoker).toBeNull();
    expect(contributor.revoker).toEqual(QUORUM);
  });

  it("needs no clock advance: the claim and revoke targets are past their cliffs, the investor's is not", () => {
    expect(ready.cliffTime).toBeLessThan(t);
    expect(contributor.cliffTime).toBeLessThan(t);
    expect(investor.cliffTime).toBeGreaterThan(t + DAY);
    // A claim or revoke built up to a day after the batch still runs before the end and far before recovery.
    for (const s of schedules) {
      expect(s.endTime).toBeGreaterThan(t + DAY + DEMO_TTL_MS);
      expect(s.recoveryTime - s.endTime).toBeGreaterThanOrEqual(30 * DAY);
    }
  });

  it("leaves a vested, unclaimed share frozen on revoke and refunds the rest", () => {
    const upperNow = t + DEMO_REVOKE_TTL_MS;
    const total = contributor.vesting[0]!.total;
    const owed = computeFrozenBundle(
      contributor.vesting,
      [{ unit: "lovelace", quantity: total.toString() }],
      contributor.startTime,
      contributor.cliffTime,
      contributor.endTime,
      upperNow,
    );
    expect(owed).toHaveLength(1);
    expect(owed[0]!.total).toBe(vestedQuantity(total, contributor.startTime, contributor.endTime, upperNow));
    expect(owed[0]!.total).toBeGreaterThan(9n * ADA); // about a third of 30 ADA
    expect(total - owed[0]!.total).toBeGreaterThan(19n * ADA);
  });

  it("lets the ready-to-claim schedule release a part now, keeping a continuation", () => {
    const total = ready.vesting[0]!.total;
    const vested = vestedQuantity(total, ready.startTime, ready.endTime, t);
    expect(vested).toBeGreaterThan(5n * ADA);
    expect(vested).toBeLessThan(total);
  });
});

describe("requiredLovelace", () => {
  it("asks for the batch's locked value plus deposits and fees up front, and nothing once done", () => {
    expect(requiredLovelace({})).toBeGreaterThan(60n * ADA + 6n * ADA);
    const done = { status: "confirmed" as const, txHash: "aa", validUntil: 0 };
    const upToBatch = { settings: done, governance: done, walletConfig: done, smartWallet: done, batch: done };
    expect(requiredLovelace(upToBatch)).toBeLessThan(10n * ADA);
    expect(requiredLovelace({ ...upToBatch, claim: done, revoke: done })).toBe(0n);
  });
});

describe("describeDemo", () => {
  it("links each confirmed step to Cardanoscan Preprod and shows skips", () => {
    const demo: PreprodDemoRecord = {
      version: 1,
      network: "preprod",
      explorers: EXPLORERS,
      operator: { note: "", primaryAddress: "addr_test1", members: [], threshold: 2 },
      scripts: {},
      steps: {
        settings: { status: "confirmed", txHash: "ab".repeat(32), validUntil: 0 },
        governance: { status: "confirmed", txHash: null, validUntil: null, note: "already registered" },
        walletConfig: { status: "submitted", txHash: "cd".repeat(32), validUntil: 1 },
      },
    };
    const lines = describeDemo(demo);
    expect(lines[0]).toContain(`https://preprod.cardanoscan.io/transaction/${"ab".repeat(32)}`);
    expect(lines[1]).toContain("already registered");
    expect(lines[2]).toMatch(/walletConfig\s+submitted/);
    expect(lines[6]).toMatch(/revoke\s+-/);
  });
});
