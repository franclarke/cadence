import type { Asset } from "@meshsdk/core";
import { vestedQuantity } from "@contracts-library/meshjs";
import type { CadenceDatum } from "cadence-off-chain";

import { formatUtc, isoUtc, LOVELACE } from "./format";

// Pure schedule math for the calendar: what is locked, vested and claimed,
// per asset unit, from a schedule's datum, its traced spends and its live
// UTxO. Units are never mixed: every figure is keyed by unit.

export const unitOfAsset = (a: { policyId: string; assetName: string }) =>
  a.policyId === "" && a.assetName === "" ? LOVELACE : a.policyId + a.assetName;

export function quantityOf(amount: readonly Asset[] | null | undefined, unit: string): bigint {
  return (amount ?? []).reduce((sum, a) => (a.unit === unit ? sum + BigInt(a.quantity) : sum), 0n);
}

/** What has vested of `total` at `time` under the cliff rule: nothing before the cliff, linear after. */
export function vestedAt(total: bigint, d: { startTime: number; cliffTime: number; endTime: number }, time: number): bigint {
  if (time < d.cliffTime) return 0n;
  return vestedQuantity(total, d.startTime, d.endTime, time);
}

/** Per-unit view of one schedule. All quantities in the unit's base unit (lovelace for ADA). */
export type UnitFigures = {
  unit: string;
  /** Total of the original grant. */
  granted: bigint;
  /** Paid out to the beneficiary by Claim transactions. */
  claimed: bigint;
  /** Vested and still in the schedule: claimable now (a frozen remainder included). */
  vestedUnclaimed: bigint;
  /** Not vested yet and still in the schedule. */
  locked: bigint;
  /** Unvested share sent to the refund address by a Revoke. */
  returned: bigint;
  /** Taken back by the locker with Cancel after recovery_time. */
  recovered: bigint;
};

/** One traced spend of a schedule: what its input held and what stayed in the schedule. */
export type Hop = {
  action: "claim" | "revoke" | "cancel";
  /** The schedule UTxO the transaction spent. */
  input: readonly Asset[];
  /** The continuation (claim) or frozen output (revoke) that stayed; null when none did. */
  kept: readonly Asset[] | null;
};

const zero = (unit: string, granted: bigint): UnitFigures => ({
  unit,
  granted,
  claimed: 0n,
  vestedUnclaimed: 0n,
  locked: 0n,
  returned: 0n,
  recovered: 0n,
});

const max0 = (n: bigint) => (n > 0n ? n : 0n);

/**
 * Figures of one schedule at `now`. The origin datum gives the grant; each
 * hop moves value out (claim: to the beneficiary; revoke: to the refund
 * address; cancel: to the locker); the live UTxO, read against the current
 * datum (the frozen one after a revoke), splits what is left into vested
 * (claimable) and locked. Min-ADA dust beyond a datum total counts as vested.
 */
export function scheduleFigures(input: {
  origin: CadenceDatum;
  hops: readonly Hop[];
  current: CadenceDatum;
  live: readonly Asset[] | null;
  now: number;
}): UnitFigures[] {
  const { origin, hops, current, live, now } = input;
  return origin.base.vesting.map((asset) => {
    const unit = unitOfAsset(asset);
    const f = zero(unit, asset.total);
    for (const hop of hops) {
      const moved = max0(quantityOf(hop.input, unit) - quantityOf(hop.kept, unit));
      if (hop.action === "claim") f.claimed += moved;
      else if (hop.action === "revoke") f.returned += moved;
      else f.recovered += moved;
    }
    if (live) {
      const held = quantityOf(live, unit);
      const terms = current.base.vesting.find((a) => unitOfAsset(a) === unit);
      // Owed: what the beneficiary may take now, as Revoke computes it.
      const unvested = terms ? terms.total - vestedAt(terms.total, { ...current.base, cliffTime: current.cliffTime }, now) : 0n;
      f.locked = held < unvested ? held : unvested;
      f.vestedUnclaimed = max0(held - unvested);
    }
    return f;
  });
}

/** Sum figures per unit across schedules. Units stay separate. */
export function sumFigures(list: readonly UnitFigures[][]): UnitFigures[] {
  const byUnit = new Map<string, UnitFigures>();
  for (const figures of list) {
    for (const f of figures) {
      const acc = byUnit.get(f.unit) ?? zero(f.unit, 0n);
      byUnit.set(f.unit, {
        unit: f.unit,
        granted: acc.granted + f.granted,
        claimed: acc.claimed + f.claimed,
        vestedUnclaimed: acc.vestedUnclaimed + f.vestedUnclaimed,
        locked: acc.locked + f.locked,
        returned: acc.returned + f.returned,
        recovered: acc.recovered + f.recovered,
      });
    }
  }
  // ADA first, then tokens in a stable order.
  return [...byUnit.values()].sort((a, b) => (a.unit === LOVELACE ? -1 : b.unit === LOVELACE ? 1 : a.unit < b.unit ? -1 : 1));
}

// ------------------------------------------------------------ unlock calendar

export type Checkpoint = { time: number; vested: bigint; delta: bigint; kind: "cliff" | "month" | "end" };

const startOfNextMonthUtc = (ms: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

/**
 * Unlock checkpoints of `total` under these terms: the cliff (where everything
 * vested since start unlocks at once), the first of every UTC month after it,
 * and the end. `delta` is what unlocks at each checkpoint.
 */
export function unlockCheckpoints(
  total: bigint,
  d: { startTime: number; cliffTime: number; endTime: number },
): Checkpoint[] {
  const times: { time: number; kind: Checkpoint["kind"] }[] = [{ time: d.cliffTime, kind: "cliff" }];
  for (let t = startOfNextMonthUtc(d.cliffTime); t < d.endTime; t = startOfNextMonthUtc(t)) {
    times.push({ time: t, kind: "month" });
  }
  times.push({ time: d.endTime, kind: "end" });
  let previous = 0n;
  return times.map(({ time, kind }) => {
    const vested = vestedAt(total, d, time);
    const delta = vested - previous;
    previous = vested;
    return { time, vested, delta, kind };
  });
}

export type CsvSchedule = {
  ref: string;
  label: string;
  status: string;
  revocable: boolean;
  datum: CadenceDatum;
  /** The Revoke's upper bound, when the schedule was revoked: later unlocks no longer happen. */
  revokedAt: number | null;
};

const csvCell = (value: string) => (/[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

/**
 * The unlock schedule as CSV, one row per schedule, unit and checkpoint, in
 * UTC. Quantities are integers in the unit's base unit (lovelace for ADA), so
 * nothing is rounded and no units are mixed.
 */
export function unlockCsv(batchId: string, schedules: readonly CsvSchedule[]): string {
  const header = [
    "batch_id", "schedule_ref", "label", "status", "revocable", "unit", "total",
    "start_utc", "cliff_utc", "end_utc", "recovery_utc",
    "checkpoint", "date_utc", "unlocks", "vested_cumulative", "note",
  ];
  const rows = [header.join(",")];
  for (const s of schedules) {
    const { base, cliffTime } = s.datum;
    const terms = { startTime: base.startTime, cliffTime, endTime: base.endTime };
    for (const asset of base.vesting) {
      for (const c of unlockCheckpoints(asset.total, terms)) {
        const note = s.revokedAt !== null && c.time > s.revokedAt ? `revoked at ${formatUtc(s.revokedAt, { seconds: true })}` : "";
        rows.push(
          [
            batchId, s.ref, s.label, s.status, String(s.revocable), unitOfAsset(asset), asset.total.toString(),
            isoUtc(base.startTime), isoUtc(cliffTime), isoUtc(base.endTime), isoUtc(base.recoveryTime),
            c.kind, isoUtc(c.time), c.delta.toString(), c.vested.toString(), note,
          ]
            .map(csvCell)
            .join(","),
        );
      }
    }
  }
  return `${rows.join("\r\n")}\r\n`;
}
