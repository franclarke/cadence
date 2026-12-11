import { describe, expect, it } from "vitest";

import { adaToLovelace, formatUtc, lovelaceToAda } from "./format";
import { DAY, parseUtc, presetRows, rowsFromCsv, toSchedules } from "./forms";
import { pct, rowSegments, timelineDomain, timelineTicks } from "./timeline";

const ADDR = "addr_test1qpw7rsrffp6lqf6uawqe323nny0v3lh6v9rl79e50rrpyc3xa26m8ygfnzvwmma44thcuajc85mvldhka98lynh4h2jq867gcd";
const KEY = "5de1c0694875f0275ceb8198aa33991ec8fefa6147ff173478c61262";
const locker = { kind: "key" as const, hash: KEY };

describe("amounts and times", () => {
  it("converts ADA and lovelace exactly", () => {
    expect(adaToLovelace("1.5")).toBe(1_500_000n);
    expect(adaToLovelace("1,000.000001")).toBe(1_000_000_001n);
    expect(adaToLovelace("0.0000001")).toBeNull();
    expect(adaToLovelace("-1")).toBeNull();
    expect(lovelaceToAda(6_666_715n)).toBe("6.666715");
    expect(lovelaceToAda(30_000_000n)).toBe("30");
  });

  it("reads typed times as UTC", () => {
    expect(parseUtc("2027-01-01")).toBe(Date.UTC(2027, 0, 1));
    expect(parseUtc("2027-01-01T12:30")).toBe(Date.UTC(2027, 0, 1, 12, 30));
    expect(parseUtc("2027-01-01T12:30:00+02:00")).toBe(Date.UTC(2027, 0, 1, 10, 30));
    expect(parseUtc("01/02/2027")).toBeNull();
    expect(formatUtc(Date.UTC(2026, 11, 11, 0, 23))).toBe("2026-12-11 00:23 UTC");
  });
});

describe("presets", () => {
  const now = Date.UTC(2026, 11, 10, 15, 42, 17);

  it("quick demo: one schedule past its cliff, one revocable with a future cliff, both to my address", () => {
    const rows = presetRows("quick", now, ADDR);
    expect(rows).toHaveLength(2);
    const { schedules, errors } = toSchedules(rows, { locker, recoveryDays: 30 });
    expect(errors).toEqual([]);
    const [ready, future] = schedules;
    expect(ready!.cliffTime).toBeLessThan(now);
    expect(ready!.revoker).toBeNull();
    expect(future!.cliffTime).toBeGreaterThan(now);
    expect(future!.revoker).toEqual(locker);
    for (const s of schedules) {
      expect(s.beneficiary).toEqual({ kind: "key", hash: KEY });
      expect(s.startTime <= s.cliffTime && s.cliffTime < s.endTime && s.endTime < s.recoveryTime).toBe(true);
      expect(s.recoveryTime - s.endTime).toBe(30 * DAY);
    }
  });

  it("team, investor and contractor presets are valid as they come", () => {
    for (const key of ["team", "investor", "contractor"] as const) {
      expect(toSchedules(presetRows(key, now, ADDR), { locker, recoveryDays: 30 }).errors, key).toEqual([]);
    }
  });
});

describe("toSchedules", () => {
  const row = (over: Partial<Parameters<typeof toSchedules>[0][number]> = {}) => ({
    id: "r",
    beneficiary: ADDR,
    amountAda: "10",
    start: "2027-01-01T00:00",
    cliff: "2027-06-01T00:00",
    end: "2028-01-01T00:00",
    revocable: false,
    ...over,
  });

  it("mirrors batch_cert's time rules and rejects bad input with field-level messages", () => {
    const bad = toSchedules(
      [
        row({ cliff: "2026-12-01T00:00" }),
        row({ end: "2027-06-01T00:00" }),
        row({ beneficiary: "addr1qmainnet" }),
        row({ amountAda: "0" }),
        row({ end: "2028-01-01T00:00", recovery: "2027-12-01T00:00" }),
      ],
      { locker, recoveryDays: 30 },
    );
    expect(bad.schedules).toEqual([]);
    expect(bad.errors.map((e) => [e.row, e.field])).toEqual([
      [1, "cliff"],
      [2, "end"],
      [3, "beneficiary"],
      [4, "amountAda"],
      [5, "recovery"],
    ]);
  });

  it("caps a batch at 20 schedules", () => {
    const rows = Array.from({ length: 21 }, (_, i) => row({ id: `r${i}` }));
    expect(toSchedules(rows, { locker, recoveryDays: 30 }).errors[0]!.message).toMatch(/at most 20/);
  });
});

describe("CSV import", () => {
  it("parses quoted fields, CRLF and a BOM, with optional recovery", () => {
    const csv = `﻿beneficiary,amount_ada,start_utc,cliff_utc,end_utc,revocable,recovery_utc\r\n"${ADDR}",12.5,2027-01-01,2027-07-01,2028-01-01,true,\r\n${ADDR},3,2027-01-01,2027-02-01,2027-08-01,no,2027-09-01\n`;
    const { rows, errors } = rowsFromCsv(csv);
    expect(errors).toEqual([]);
    expect(rows.map((r) => [r.amountAda, r.revocable, r.recovery])).toEqual([
      ["12.5", true, undefined],
      ["3", false, "2027-09-01T00:00"],
    ]);
    expect(toSchedules(rows, { locker, recoveryDays: 30 }).errors).toEqual([]);
  });

  it("names missing columns and bad booleans", () => {
    expect(rowsFromCsv("beneficiary,amount_ada\nx,1").errors[0]).toMatch(/Missing column/);
    const { rows, errors } = rowsFromCsv(
      `beneficiary,amount_ada,start_utc,cliff_utc,end_utc,revocable\n${ADDR},1,2027-01-01,2027-02-01,2027-03-01,true\n${ADDR},1,2027-01-01,2027-02-01,2027-03-01,maybe`,
    );
    expect(errors[0]).toMatch(/Line 3: revocable/);
    expect(rows).toEqual([]);
  });
});

describe("timeline geometry", () => {
  const row = {
    key: "a",
    label: "a",
    status: "active",
    revocable: true,
    start: Date.UTC(2027, 0, 1),
    cliff: Date.UTC(2027, 3, 1),
    end: Date.UTC(2028, 0, 1),
    recovery: Date.UTC(2028, 1, 1),
    revokedAt: null,
    amount: "1 ADA",
  };

  it("spans every row and today, with month-aligned ticks", () => {
    const now = Date.UTC(2026, 11, 1);
    const d = timelineDomain([row], now);
    expect(d.from).toBeLessThan(now);
    expect(d.to).toBeGreaterThan(row.end);
    const ticks = timelineTicks(d);
    expect(ticks.length).toBeGreaterThan(2);
    expect(ticks.every((t) => new Date(t.time).getUTCDate() === 1)).toBe(true);
    expect(pct(d, d.from - 1)).toBe(0);
  });

  it("draws accrual before the cliff, vesting after it, and cuts at a revoke", () => {
    const d = timelineDomain([row], Date.UTC(2027, 0, 1));
    expect(rowSegments(d, row, Date.UTC(2027, 1, 1))).toMatchObject({ vested: null, revoked: null });
    expect(rowSegments(d, row, Date.UTC(2027, 1, 1)).accruing).not.toBeNull();
    expect(rowSegments(d, row, Date.UTC(2027, 5, 1)).vested).not.toBeNull();
    const revoked = rowSegments(d, { ...row, revokedAt: Date.UTC(2027, 6, 1) }, Date.UTC(2027, 9, 1));
    expect(revoked.revoked).not.toBeNull();
    expect(revoked.vested!.left + revoked.vested!.width).toBeCloseTo(pct(d, Date.UTC(2027, 6, 1)));
  });
});
