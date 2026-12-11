// Resumable, duplicate-safe submission of one transaction per named step.
//
// Every step's transaction carries a validity upper bound (`until`). The
// runner writes a checkpoint (status "signed", tx hash, `until`, the signed
// bytes in a side store) BEFORE it submits, marks "submitted" once the bytes
// are handed off, and "confirmed" once the indexer shows the tx in a block.
// A re-run after a crash or timeout never builds a second transaction while
// the first one could still land:
//
//   • on chain                      → confirmed, nothing is rebuilt;
//   • not on chain, still valid     → the SAME signed bytes are resubmitted
//                                     (same hash: it lands at most once) and
//                                     awaited;
//   • not on chain, the chain's tip → the ledger can no longer accept those
//     past `until` + a lag margin     bytes, so the attempt is recorded as
//                                     abandoned and the step is rebuilt.
//
// No Node-only dependencies: the store and the chain are injected.

export type StepStatus = "signed" | "submitted" | "confirmed";

/** Public evidence of one step: hashes, bounds, timestamps. No secrets. */
export type StepRecord = {
  status: StepStatus;
  /** Null when the step needed no transaction (already done on chain). */
  txHash: string | null;
  /** Upper validity bound (POSIX ms) of `txHash`; null when skipped. */
  validUntil: number | null;
  signedAt?: string;
  submittedAt?: string;
  confirmedAt?: string;
  /** Why no transaction was needed, or how an existing one was adopted. */
  note?: string;
  /** Earlier attempts that provably can no longer land. */
  abandoned?: { txHash: string; validUntil: number | null; reason: string }[];
};

/** What the runner needs of a built, fully signed transaction (a Mesh `BuiltTx`). */
export interface CheckpointTx {
  readonly txHash: string;
  readonly validity?: { until?: number };
  readonly signedTx: string | undefined;
  submit(options?: { signal?: AbortSignal }): Promise<unknown>;
  toJSON(): unknown;
}

export type TxChainStatus = "absent" | "valid" | "invalid";

export interface CheckpointChain {
  /** `absent` (not in a block yet), `valid`, or `invalid` (a script failed, collateral taken). */
  txStatus(txHash: string): Promise<TxChainStatus>;
  /** The time (POSIX ms) of the indexer's latest block. */
  tip(): Promise<number>;
  /** A submittable transaction from the JSON `toJSON()` wrote. */
  restore(json: unknown): Promise<CheckpointTx>;
  /** After inclusion: let the indexer's address view catch up (best effort). */
  settle(txHash: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

/** Persists on every call, so a crash never loses a written checkpoint. */
export interface CheckpointStore {
  get(step: string): StepRecord | undefined;
  set(step: string, record: StepRecord): void;
  getPending(step: string): unknown;
  setPending(step: string, json: unknown): void;
}

/**
 * What a step's builder returns: a signed transaction plus `commit`, which
 * writes the step's deployment data (seed refs, batch id...) into the record
 * the store persists with the "signed" checkpoint; or a skip.
 */
export type StepBuild = { tx: CheckpointTx; commit: () => void } | { skip: string };

export type CheckpointOptions = {
  /** How long past `until` an absent tx counts as dead (indexer lag). */
  marginMs?: number;
  pollMs?: number;
  /** Consecutive indexer errors tolerated while polling. */
  maxErrors?: number;
  log?: (line: string) => void;
  now?: () => Date;
};

export const CONFIRM_MARGIN_MS = 120_000;
export const POLL_MS = 5_000;
const SUBMIT_TIMEOUT_MS = 45_000;

/** A transaction that may no longer land: chain time past its bound plus the margin. */
export function isPastValidity(tip: number, validUntil: number, marginMs = CONFIRM_MARGIN_MS): boolean {
  return tip > validUntil + marginMs;
}

export class StepFailedError extends Error {}

/**
 * Run step `name` to confirmation, resuming whatever checkpoint the store
 * holds. Returns the confirmed record. Throws StepFailedError when the ledger
 * refuses the transaction or it lands with a failed script, and when a rebuilt
 * transaction also expires; a re-run resumes safely from the checkpoint.
 */
export async function runCheckpointedStep(
  name: string,
  chain: CheckpointChain,
  store: CheckpointStore,
  build: () => Promise<StepBuild>,
  opts: CheckpointOptions = {},
): Promise<StepRecord> {
  const marginMs = opts.marginMs ?? CONFIRM_MARGIN_MS;
  const log = opts.log ?? (() => {});
  const stamp = () => (opts.now ?? (() => new Date()))().toISOString();

  const confirm = async (record: StepRecord): Promise<"confirmed" | "expired"> => {
    let errors = 0;
    for (;;) {
      let status: TxChainStatus;
      let tip: number;
      try {
        status = await chain.txStatus(record.txHash!);
        tip = status === "absent" ? await chain.tip() : 0;
        errors = 0;
      } catch (error) {
        if (++errors >= (opts.maxErrors ?? 10)) throw error;
        await chain.sleep(opts.pollMs ?? POLL_MS);
        continue;
      }
      if (status === "invalid") {
        throw new StepFailedError(
          `${name}: ${record.txHash} is in a block with a failed script (collateral taken); inspect it before re-running`,
        );
      }
      if (status === "valid") {
        await chain.settle(record.txHash!);
        const confirmed: StepRecord = { ...record, status: "confirmed", confirmedAt: stamp() };
        store.set(name, confirmed);
        store.setPending(name, undefined);
        log(`✓ ${name}: ${record.txHash} confirmed`);
        return "confirmed";
      }
      if (isPastValidity(tip, record.validUntil!, marginMs)) return "expired";
      await chain.sleep(opts.pollMs ?? POLL_MS);
    }
  };

  const existing = store.get(name);
  if (existing?.status === "confirmed") return existing;
  let abandoned = existing?.abandoned ?? [];

  if (existing && existing.txHash !== null) {
    if (existing.validUntil === null) {
      throw new StepFailedError(`${name}: checkpoint ${existing.txHash} has no validity bound; resolve it by hand`);
    }
    log(`… ${name}: resuming ${existing.status} ${existing.txHash}`);
    const json = store.getPending(name);
    if (
      json !== undefined &&
      (await chain.txStatus(existing.txHash)) === "absent" &&
      !isPastValidity(await chain.tip(), existing.validUntil, 0)
    ) {
      const tx = await chain.restore(json);
      if (tx.txHash !== existing.txHash || tx.validity?.until !== existing.validUntil || tx.signedTx === undefined) {
        throw new StepFailedError(`${name}: the pending signed transaction does not match checkpoint ${existing.txHash}`);
      }
      try {
        await tx.submit({ signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS) });
      } catch (error) {
        log(`  resubmit of ${existing.txHash}: ${messageOf(error)}; waiting for the chain`);
      }
    }
    if ((await confirm(existing)) === "confirmed") return store.get(name)!;
    abandoned = [
      ...abandoned,
      { txHash: existing.txHash, validUntil: existing.validUntil, reason: "not on chain after its validity ended" },
    ];
    store.setPending(name, undefined);
    log(`  ${name}: ${existing.txHash} expired unconfirmed; rebuilding`);
  }

  const built = await build();
  if ("skip" in built) {
    const record: StepRecord = {
      status: "confirmed",
      txHash: null,
      validUntil: null,
      confirmedAt: stamp(),
      note: built.skip,
      ...(abandoned.length > 0 ? { abandoned } : {}),
    };
    store.set(name, record);
    log(`✓ ${name}: ${built.skip}`);
    return record;
  }
  const { tx } = built;
  const until = tx.validity?.until;
  if (until === undefined) {
    throw new StepFailedError(`${name}: refusing to submit a transaction without a validity upper bound`);
  }
  if (tx.signedTx === undefined) throw new StepFailedError(`${name}: the transaction is missing signatures`);

  // Store the signed bytes, then the public checkpoint. A crash between these
  // writes leaves unused bytes: no submission can occur before both complete.
  store.setPending(name, tx.toJSON());
  built.commit();
  const signed: StepRecord = {
    status: "signed",
    txHash: tx.txHash,
    validUntil: until,
    signedAt: stamp(),
    ...(abandoned.length > 0 ? { abandoned } : {}),
  };
  store.set(name, signed);

  let submitted = signed;
  try {
    await tx.submit({ signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS) });
    submitted = { ...signed, status: "submitted", submittedAt: stamp() };
    store.set(name, submitted);
    log(`→ ${name}: submitted ${tx.txHash}`);
  } catch (error) {
    if (codeOf(error) === "REJECTED") {
      throw new StepFailedError(
        `${name}: the ledger refused ${tx.txHash}: ${messageOf(error)}. ` +
          `It cannot land; re-run after ${new Date(until + marginMs).toISOString()} to rebuild it.`,
      );
    }
    log(`  ${name}: submit outcome unknown (${messageOf(error)}); waiting for the chain`);
  }
  if ((await confirm(submitted)) === "confirmed") return store.get(name)!;
  // The checkpoint stays: a re-run sees it expired, records it abandoned and rebuilds.
  throw new StepFailedError(`${name}: ${tx.txHash} expired without confirming; re-run to rebuild it`);
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
