// Geometry of the unlock calendar: one shared UTC time axis for every row.

export type TimelineRow = {
  key: string;
  label: string;
  status: string;
  revocable: boolean;
  start: number;
  cliff: number;
  end: number;
  recovery: number;
  /** The revoke's upper bound; vesting stopped there. */
  revokedAt: number | null;
  /** e.g. "30 ADA" */
  amount: string;
};

export type Domain = { from: number; to: number };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** From the earliest start to the latest end (and `now`, when outside), padded 2% each side. */
export function timelineDomain(rows: readonly TimelineRow[], now: number): Domain {
  if (rows.length === 0) return { from: now - 86_400_000, to: now + 86_400_000 };
  const from = Math.min(now, ...rows.map((r) => r.start));
  const to = Math.max(now, ...rows.map((r) => r.end));
  const pad = Math.max((to - from) * 0.02, 3_600_000);
  return { from: from - pad, to: to + pad };
}

/** Position of `t` along the axis, in percent, clamped to [0, 100]. */
export function pct(domain: Domain, t: number): number {
  const p = ((t - domain.from) / (domain.to - domain.from)) * 100;
  return Math.min(100, Math.max(0, p));
}

/**
 * Axis ticks on UTC month boundaries: monthly up to ~8 months, quarterly up
 * to ~3 years, yearly beyond.
 */
export function timelineTicks(domain: Domain): { time: number; label: string }[] {
  const months = (domain.to - domain.from) / (30.44 * 86_400_000);
  const step = months <= 8 ? 1 : months <= 36 ? 3 : 12;
  const first = new Date(domain.from);
  let y = first.getUTCFullYear();
  let m = first.getUTCMonth() + 1;
  // Align to the step (quarters start Jan/Apr/Jul/Oct, years in Jan).
  while (m % step !== 0 && step !== 1) m++;
  if (step === 12) m = 12;
  const ticks: { time: number; label: string }[] = [];
  for (let guard = 0; guard < 200; guard++) {
    const t = Date.UTC(y, m, 1);
    if (t > domain.to) break;
    if (t >= domain.from) {
      const d = new Date(t);
      ticks.push({ time: t, label: step === 12 ? String(d.getUTCFullYear()) : `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}` });
    }
    m += step;
    if (m >= 12) {
      y += Math.floor(m / 12);
      m %= 12;
    }
  }
  return ticks;
}

/**
 * The bar of one row at `now`, as axis percentages: the whole term, the part
 * vested so far (claimable once past the cliff), the part accruing before the
 * cliff, and the part a revoke cancelled.
 */
export function rowSegments(domain: Domain, row: TimelineRow, now: number) {
  const stop = row.revokedAt ?? row.end;
  const done = row.status === "claimed" || row.status === "cancelled";
  const reached = done ? stop : Math.min(now, stop);
  const span = (a: number, b: number) => (b > a ? { left: pct(domain, a), width: pct(domain, b) - pct(domain, a) } : null);
  return {
    term: span(row.start, row.end),
    vested: reached >= row.cliff ? span(row.start, reached) : null,
    accruing: reached < row.cliff ? span(row.start, reached) : null,
    revoked: row.revokedAt !== null ? span(row.revokedAt, row.end) : null,
    cliff: pct(domain, row.cliff),
  };
}
