import { vestedQuantity } from "@contracts-library/meshjs";
import type { CadenceDatum } from "cadence-off-chain";
import { describe, expect, it } from "vitest";

import { demo } from "./deployment";
import { scheduleFigures, sumFigures, unlockCheckpoints, unlockCsv, vestedAt } from "./vesting";

const KEY = { kind: "key" as const, hash: "5de1c0694875f0275ceb8198aa33991ec8fefa6147ff173478c61262" };
const TOKEN_POLICY = "a".repeat(56);
const TOKEN = `${TOKEN_POLICY}55534443`;

/** A demo schedule from deployments/preprod.json as a CadenceDatum. */
function demoDatum(label: string): CadenceDatum {
  const s = demo.batch.schedules.find((x) => x.label === label)!;
  return {
    base: {
      beneficiary: s.beneficiary,
      locker: s.locker,
      vesting: s.vesting.map((v) => ({ policyId: "", assetName: "", total: BigInt(v.total) })),
      startTime: s.startTime,
      endTime: s.endTime,
      recoveryTime: s.recoveryTime,
    },
    cliffTime: s.cliffTime,
    revoker: s.revoker,
    batchId: demo.batch.batchId,
  };
}

const ada = (n: bigint | string) => [{ unit: "lovelace", quantity: String(n) }];
const balanced = (f: ReturnType<typeof scheduleFigures>[number]) => f.claimed + f.vestedUnclaimed + f.locked + f.returned + f.recovered;

describe("vestedAt", () => {
  it("vests nothing before the cliff and linearly from start after it", () => {
    const d = { startTime: 0, cliffTime: 500, endTime: 1000 };
    expect(vestedAt(1000n, d, 499)).toBe(0n);
    expect(vestedAt(1000n, d, 500)).toBe(500n);
    expect(vestedAt(1000n, d, 2000)).toBe(1000n);
  });
});

describe("scheduleFigures on the Preprod demo", () => {
  it("partial claim: the recorded 6.666715 ADA is claimed, the rest splits into vested and locked", () => {
    const datum = demoDatum("ready-to-claim");
    const claimedAt = 1796948615000;
    const kept = 20_000_000n - 6_666_715n;
    expect(vestedQuantity(20_000_000n, datum.base.startTime, datum.base.endTime, claimedAt)).toBe(6_666_715n);
    const now = claimedAt + 86_400_000;
    const [f] = scheduleFigures({
      origin: datum,
      hops: [{ action: "claim", input: ada(20_000_000n), kept: ada(kept) }],
      current: datum,
      live: ada(kept),
      now,
    });
    expect(f!.claimed).toBe(6_666_715n);
    expect(f!.locked).toBe(20_000_000n - vestedQuantity(20_000_000n, datum.base.startTime, datum.base.endTime, now));
    expect(f!.vestedUnclaimed).toBeGreaterThan(0n);
    expect(balanced(f!)).toBe(f!.granted);
  });

  it("revoke: the unvested part is returned, the vested part stays frozen and becomes claimable", () => {
    const datum = demoDatum("contributor-revocable");
    const upper = demo.revoke.upperNow;
    const frozenTotal = BigInt(demo.revoke.frozenVesting[0]!.total);
    const frozen: CadenceDatum = {
      ...datum,
      revoker: null,
      base: { ...datum.base, endTime: upper, vesting: [{ policyId: "", assetName: "", total: frozenTotal }] },
    };
    const [f] = scheduleFigures({
      origin: datum,
      hops: [{ action: "revoke", input: ada(30_000_000n), kept: ada(frozenTotal) }],
      current: frozen,
      live: ada(frozenTotal),
      now: upper + 60_000,
    });
    expect(f).toMatchObject({
      granted: 30_000_000n,
      returned: BigInt(demo.revoke.refund.lovelace!),
      vestedUnclaimed: 10_000_680n,
      locked: 0n,
      claimed: 0n,
    });
  });

  it("before the cliff everything still held is locked", () => {
    const datum = demoDatum("investor-cliff-irrevocable");
    const [f] = scheduleFigures({ origin: datum, hops: [], current: datum, live: ada(10_000_000n), now: datum.cliffTime - 1 });
    expect(f).toMatchObject({ locked: 10_000_000n, vestedUnclaimed: 0n, claimed: 0n });
  });

  it("revoke before the cliff (nothing owed) and cancel are terminal", () => {
    const datum = demoDatum("contributor-revocable");
    const [revoked] = scheduleFigures({
      origin: datum,
      hops: [{ action: "revoke", input: ada(30_000_000n), kept: null }],
      current: datum,
      live: null,
      now: datum.cliffTime - 1,
    });
    expect(revoked).toMatchObject({ returned: 30_000_000n, locked: 0n, vestedUnclaimed: 0n });
    const [cancelled] = scheduleFigures({
      origin: datum,
      hops: [
        { action: "claim", input: ada(30_000_000n), kept: ada(25_000_000n) },
        { action: "cancel", input: ada(25_000_000n), kept: null },
      ],
      current: datum,
      live: null,
      now: datum.base.recoveryTime + 1,
    });
    expect(cancelled).toMatchObject({ claimed: 5_000_000n, recovered: 25_000_000n, locked: 0n });
    expect(balanced(cancelled!)).toBe(30_000_000n);
  });

  it("keeps units apart: ADA and a token are never summed together", () => {
    const datum: CadenceDatum = {
      base: {
        beneficiary: KEY,
        locker: KEY,
        vesting: [
          { policyId: "", assetName: "", total: 5_000_000n },
          { policyId: TOKEN_POLICY, assetName: "55534443", total: 1000n },
        ],
        startTime: 0,
        endTime: 1000,
        recoveryTime: 2000,
      },
      cliffTime: 0,
      revoker: null,
      batchId: "",
    };
    const live = [
      { unit: "lovelace", quantity: "5000000" },
      { unit: TOKEN, quantity: "1000" },
    ];
    const figures = scheduleFigures({ origin: datum, hops: [], current: datum, live, now: 250 });
    expect(figures.map((f) => f.unit)).toEqual(["lovelace", TOKEN]);
    expect(figures[1]).toMatchObject({ vestedUnclaimed: 250n, locked: 750n });
    const totals = sumFigures([figures, figures]);
    expect(totals.find((t) => t.unit === TOKEN)!.granted).toBe(2000n);
    expect(totals.find((t) => t.unit === "lovelace")!.granted).toBe(10_000_000n);
  });
});

describe("unlock calendar and CSV", () => {
  const terms = { startTime: Date.UTC(2027, 0, 1), cliffTime: Date.UTC(2027, 3, 1), endTime: Date.UTC(2027, 11, 31) };

  it("unlocks the accrued amount at the cliff, then monthly, ending at the total", () => {
    const points = unlockCheckpoints(1_000_000n, terms);
    expect(points[0]).toMatchObject({ kind: "cliff", time: terms.cliffTime });
    expect(points[0]!.delta).toBeGreaterThan(0n);
    expect(points.at(-1)).toMatchObject({ kind: "end", vested: 1_000_000n });
    expect(points.reduce((s, p) => s + p.delta, 0n)).toBe(1_000_000n);
    expect(points.filter((p) => p.kind === "month").every((p) => new Date(p.time).getUTCDate() === 1)).toBe(true);
  });

  it("writes UTC ISO dates and integer quantities, and marks unlocks after a revoke", () => {
    const datum = demoDatum("contributor-revocable");
    const csv = unlockCsv(demo.batch.batchId, [
      { ref: "x#1", label: 'with "quote", comma', status: "frozen", revocable: true, datum, revokedAt: demo.revoke.upperNow },
    ]);
    const [header, first] = csv.split("\r\n");
    expect(header).toBe(
      "batch_id,schedule_ref,label,status,revocable,unit,total,start_utc,cliff_utc,end_utc,recovery_utc,checkpoint,date_utc,unlocks,vested_cumulative,note",
    );
    expect(first).toContain('"with ""quote"", comma"');
    expect(first).toMatch(/,lovelace,30000000,\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z,/);
    expect(csv).toMatch(/revoked at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/);
    expect(csv.trim().split("\r\n").at(-1)).toMatch(/,end,.*,30000000,revoked at/);
  });
});
