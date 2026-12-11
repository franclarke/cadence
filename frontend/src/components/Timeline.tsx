import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";

import { formatUtc, formatUtcDate } from "../lib/format";
import { pct, rowSegments, timelineDomain, timelineTicks, type TimelineRow } from "../lib/timeline";
import { Badge } from "./ui";
import { StatusBadge } from "./status";

function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/**
 * The unlock calendar: one row per schedule on a shared UTC axis. Bars are
 * decorative (aria-hidden); every date they draw is also written in the row,
 * and the schedule table below repeats them in full.
 */
export function Timeline({ rows, now, details }: { rows: TimelineRow[]; now: number; details?: (row: TimelineRow) => ReactNode }) {
  const domain = timelineDomain(rows, now);
  const ticks = timelineTicks(domain);
  const nowPct = pct(domain, now);
  const axis = useRef<HTMLDivElement>(null);
  const width = useWidth(axis);
  // Label every k-th tick so labels (~72 px each) never overlap.
  const every = width > 0 ? Math.max(1, Math.ceil((ticks.length * 72) / width)) : 1;
  return (
    <div className="timeline">
      <div className="timeline-axis" aria-hidden="true">
        <div className="timeline-label-col" />
        <div className="timeline-track-col" ref={axis}>
          {ticks.map((t, i) =>
            i % every === 0 && Math.abs(pct(domain, t.time) - nowPct) > 6 ? (
              <span key={t.time} className="tick" style={{ left: `${pct(domain, t.time)}%` }}>
                {t.label}
              </span>
            ) : null,
          )}
          <span className="now-label" style={{ left: `${nowPct}%` }}>
            Today
          </span>
        </div>
      </div>
      <ol className="timeline-rows">
        {rows.map((row) => {
          const seg = rowSegments(domain, row, now);
          return (
            <li key={row.key} className="timeline-row">
              <div className="timeline-label-col">
                <p className="row-title">{row.label}</p>
                <p className="row-meta">
                  <span className="num">{row.amount}</span>
                  <StatusBadge status={row.status} />
                  {row.revocable ? <Badge tone="warning">Revocable</Badge> : <Badge>Irrevocable</Badge>}
                </p>
              </div>
              <div className="timeline-track-col">
                <div className="track" aria-hidden="true">
                  {ticks.map((t) => (
                    <span key={t.time} className="gridline" style={{ left: `${pct(domain, t.time)}%` }} />
                  ))}
                  {seg.term && <span className="seg seg-term" style={{ left: `${seg.term.left}%`, width: `${seg.term.width}%` }} />}
                  {seg.accruing && (
                    <span className="seg seg-accruing" style={{ left: `${seg.accruing.left}%`, width: `${seg.accruing.width}%` }} />
                  )}
                  {seg.vested && <span className="seg seg-vested" style={{ left: `${seg.vested.left}%`, width: `${seg.vested.width}%` }} />}
                  {seg.revoked && (
                    <span className="seg seg-revoked" style={{ left: `${seg.revoked.left}%`, width: `${seg.revoked.width}%` }} />
                  )}
                  <span className="cliff-mark" style={{ left: `${seg.cliff}%` }} />
                  <span className="now-line" style={{ left: `${nowPct}%` }} />
                </div>
                <p className="row-dates num">
                  <span>Start {formatUtcDate(row.start)}</span>
                  <span>Cliff {formatUtcDate(row.cliff)}</span>
                  <span>End {formatUtcDate(row.end)}</span>
                  {row.revokedAt !== null && <span>Revoked {formatUtc(row.revokedAt)}</span>}
                  <span className="recovery">Recovery {formatUtcDate(row.recovery)}</span>
                </p>
                {details?.(row)}
              </div>
            </li>
          );
        })}
      </ol>
      <ul className="legend" aria-label="Legend">
        <li>
          <span className="swatch swatch-vested" aria-hidden="true" /> Vested
        </li>
        <li>
          <span className="swatch swatch-accruing" aria-hidden="true" /> Accruing, locked until the cliff
        </li>
        <li>
          <span className="swatch swatch-term" aria-hidden="true" /> Not vested yet
        </li>
        <li>
          <span className="swatch swatch-revoked" aria-hidden="true" /> Stopped by a revoke
        </li>
        <li>
          <span className="swatch swatch-cliff" aria-hidden="true" /> Cliff
        </li>
        <li>
          <span className="swatch swatch-now" aria-hidden="true" /> Today ({formatUtcDate(now)})
        </li>
      </ul>
    </div>
  );
}
