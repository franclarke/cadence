import {
  blockfrostLineageSource,
  decodeCadenceDatum,
  fetchBatchLineage,
  type BatchLineage,
  type CadenceDatum,
  type LineageSource,
  type LineageTx,
  type LineageUtxo,
  type ScheduleLineage,
  type ScheduleRisk,
  scheduleRisks,
  type ScheduleStatus,
} from "cadence-off-chain";

import { cadence, chainNow, provider, slotToTime } from "./chain";
import { demoLabels } from "./deployment";
import { refOf } from "./format";
import { type Hop, scheduleFigures, sumFigures, type UnitFigures } from "./vesting";

// Loads a batch from Preprod: the canonical BatchCert lineage (verified by
// cadence-off-chain's `fetchBatchLineage`), then, for each schedule it could
// follow, what each spend moved, so the calendar can show locked, vested and
// claimed per unit. A schedule whose lineage cannot be verified shows no
// figures rather than guessed ones.

export const BATCH_ID = /^[0-9a-f]{64}$/;

export type HistoryEntry = {
  txHash: string;
  action: "create" | "claim" | "revoke" | "cancel";
  validFrom?: number;
  validUntil?: number;
};

export type ScheduleView = {
  ref: string;
  label: string;
  /** Terms as created by the BatchCert mint. */
  datum: CadenceDatum;
  /** Terms now: the frozen datum after a revoke. */
  current: CadenceDatum;
  status: ScheduleStatus;
  certified: boolean;
  reason?: string;
  live: LineageUtxo | null;
  history: HistoryEntry[];
  /** Per unit; empty when the lineage could not be verified. */
  figures: UnitFigures[];
  revocable: boolean;
  /** The revoke's upper bound (POSIX ms) when the schedule was revoked. */
  revokedAt: number | null;
  /** The address the BatchCert mint locked the schedule at. */
  lockAddress: string;
  /** Terms batch_cert accepts that the beneficiary should still check. */
  risks: ScheduleRisk[];
};

export type BatchView = {
  batchId: string;
  certified: boolean;
  reason?: string;
  mintTxHash: string;
  receipt: BatchLineage["receipt"];
  schedules: ScheduleView[];
  totals: UnitFigures[];
  /** Preprod's latest block time the figures were computed at. */
  now: number;
};

const sameRef = (a: { txHash: string; outputIndex: number }, b: { txHash: string; outputIndex: number }) =>
  a.txHash === b.txHash && a.outputIndex === b.outputIndex;

const datumText = (d: CadenceDatum) => JSON.stringify(d, (_, v) => (typeof v === "bigint" ? v.toString() : v));

function decodeOrNull(cbor: string | null): CadenceDatum | null {
  try {
    return cbor ? decodeCadenceDatum(cbor) : null;
  } catch {
    return null;
  }
}

/**
 * Replays a verified lineage to find what each spend kept in the schedule:
 * a claim's continuation (same address, same datum), a revoke's frozen
 * output (the one output at the schedule's address), or nothing.
 */
async function traceHops(source: LineageSource, mintTx: LineageTx, s: ScheduleLineage): Promise<{ hops: Hop[]; history: HistoryEntry[] }> {
  let current: LineageUtxo | undefined = mintTx.outputs.find((o) => sameRef(o, s.origin));
  let datum = s.datum;
  const hops: Hop[] = [];
  const history: HistoryEntry[] = [{ txHash: s.origin.txHash, action: "create" }];
  for (const step of s.txHistory.slice(1)) {
    if (!current || step.action === "create") throw new Error("lineage history out of order");
    const tx = await source.fetchTx(step.txHash);
    const atAddress = tx.outputs.filter((o) => o.address === current!.address);
    let kept: LineageUtxo | null = null;
    if (step.action === "revoke") {
      kept = atAddress[0] ?? null;
    } else if (step.action === "claim" && (tx.validFrom ?? 0) < datum.base.endTime) {
      kept = atAddress.find((o) => {
        const d = decodeOrNull(o.datum);
        return d !== null && datumText(d) === datumText(datum);
      }) ?? null;
    }
    hops.push({ action: step.action, input: current.amount, kept: kept?.amount ?? null });
    history.push({
      txHash: step.txHash,
      action: step.action,
      ...(tx.validFrom !== undefined ? { validFrom: tx.validFrom } : {}),
      ...(tx.validUntil !== undefined ? { validUntil: tx.validUntil } : {}),
    });
    if (kept && step.action === "revoke") datum = decodeOrNull(kept.datum) ?? datum;
    current = kept ?? undefined;
  }
  return { hops, history };
}

export async function loadBatch(batchId: string, labels: Record<string, string> = demoLabels): Promise<BatchView> {
  const { scripts } = cadence();
  const source = blockfrostLineageSource(provider, { slotToTime });
  const [lineage, now] = await Promise.all([
    fetchBatchLineage(source, batchId, { certPolicyId: scripts.certPolicyId, vestingHash: scripts.vestingHash }),
    chainNow(),
  ]);
  const mintTx = await source.fetchTx(lineage.mintTxHash);
  const schedules: ScheduleView[] = [];
  for (const [index, s] of lineage.schedules.entries()) {
    const ref = refOf(s.origin);
    const base = {
      ref,
      label: labels[ref] ?? `Schedule ${index + 1}`,
      datum: s.datum,
      current: s.currentDatum,
      status: s.status,
      certified: s.certified,
      ...(s.reason ? { reason: s.reason } : {}),
      live: s.liveUtxo,
      revocable: s.datum.revoker !== null,
      lockAddress: s.lockAddress,
      risks: scheduleRisks(s.datum.base, s.lockAddress),
    };
    if (!s.certified) {
      schedules.push({
        ...base,
        history: s.txHistory.map((h) => ({ txHash: h.txHash, action: h.action })),
        figures: [],
        revokedAt: null,
      });
      continue;
    }
    const { hops, history } = await traceHops(source, mintTx, s);
    const revoke = history.find((h) => h.action === "revoke");
    schedules.push({
      ...base,
      history,
      figures: scheduleFigures({ origin: s.datum, hops, current: s.currentDatum, live: s.liveUtxo?.amount ?? null, now }),
      revokedAt: revoke?.validUntil ?? null,
    });
  }
  return {
    batchId,
    certified: lineage.certified,
    ...(lineage.reason ? { reason: lineage.reason } : {}),
    mintTxHash: lineage.mintTxHash,
    receipt: lineage.receipt,
    schedules,
    totals: sumFigures(schedules.filter((s) => s.certified).map((s) => s.figures)),
    now,
  };
}
