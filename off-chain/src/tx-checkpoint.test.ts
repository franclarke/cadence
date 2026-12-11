import { describe, expect, it } from "vitest";

import {
  type CheckpointChain,
  type CheckpointStore,
  type CheckpointTx,
  isPastValidity,
  runCheckpointedStep,
  type StepBuild,
  StepFailedError,
  type StepRecord,
  type TxChainStatus,
} from "./tx-checkpoint.js";

// A simulated chain: time advances only through `sleep`, and a transaction is
// on chain only once a submit (or the test) puts it there.

const T0 = 1_700_000_000_000;
const MARGIN = 120_000;

type World = {
  chain: CheckpointChain;
  store: CheckpointStore & { records: Record<string, StepRecord>; pendings: Record<string, unknown> };
  events: string[];
  onChain: Map<string, TxChainStatus>;
  now: () => number;
  tx: (hash: string, opts?: { until?: number; land?: boolean; submitError?: unknown; signed?: boolean }) => CheckpointTx;
};

function world(opts: { failStatusCalls?: number } = {}): World {
  let tip = T0;
  let failStatus = opts.failStatusCalls ?? 0;
  const events: string[] = [];
  const onChain = new Map<string, TxChainStatus>();
  const behaviours = new Map<string, { land: boolean; submitError?: unknown }>();
  const records: Record<string, StepRecord> = {};
  const pendings: Record<string, unknown> = {};

  const tx: World["tx"] = (hash, o = {}) => {
    behaviours.set(hash, { land: o.land ?? true, submitError: o.submitError });
    return {
      txHash: hash,
      validity: o.until === undefined && "until" in o ? {} : { until: o.until ?? T0 + 600_000 },
      signedTx: o.signed === false ? undefined : `signed-${hash}`,
      async submit() {
        events.push(`submit ${hash}`);
        const b = behaviours.get(hash)!;
        if (b.land) onChain.set(hash, "valid");
        if (b.submitError) throw b.submitError;
        return this;
      },
      toJSON: () => ({ hash }),
    };
  };

  const chain: CheckpointChain = {
    async txStatus(hash) {
      if (failStatus > 0) {
        failStatus--;
        throw new Error("503 from the indexer");
      }
      return onChain.get(hash) ?? "absent";
    },
    tip: async () => tip,
    async restore(json) {
      const hash = (json as { hash: string }).hash;
      events.push(`restore ${hash}`);
      return tx(hash, { land: behaviours.get(hash)?.land ?? true });
    },
    settle: async (hash) => {
      events.push(`settle ${hash}`);
    },
    sleep: async (ms) => {
      tip += ms;
    },
  };

  const store = {
    records,
    pendings,
    get: (step: string) => records[step],
    set: (step: string, record: StepRecord) => {
      records[step] = record;
      events.push(`checkpoint ${step} ${record.status}`);
    },
    getPending: (step: string) => pendings[step],
    setPending: (step: string, json: unknown) => {
      if (json === undefined) delete pendings[step];
      else pendings[step] = json;
    },
  };
  return { chain, store, events, onChain, now: () => tip, tx };
}

const run = (w: World, build: () => Promise<StepBuild>) =>
  runCheckpointedStep("step", w.chain, w.store, build, { marginMs: MARGIN, pollMs: 5_000 });

describe("runCheckpointedStep", () => {
  it("checkpoints the signed tx and its data before submitting, then confirms it", async () => {
    const w = world();
    let committed = false;
    const record = await run(w, async () => ({
      tx: w.tx("aa"),
      commit: () => {
        committed = true;
        w.events.push("commit");
      },
    }));
    expect(committed).toBe(true);
    expect(w.events).toEqual([
      "commit",
      "checkpoint step signed",
      "submit aa",
      "checkpoint step submitted",
      "settle aa",
      "checkpoint step confirmed",
    ]);
    expect(record).toMatchObject({ status: "confirmed", txHash: "aa", validUntil: T0 + 600_000 });
    expect(w.store.pendings).toEqual({}); // the signed bytes are dropped once confirmed
  });

  it("keeps the signed bytes while the tx is unconfirmed", async () => {
    const w = world();
    const attempt = run(w, async () => ({ tx: w.tx("aa", { land: false }), commit: () => {} }));
    await expect(attempt).rejects.toThrow(StepFailedError);
    expect(w.store.records.step).toMatchObject({ status: "submitted", txHash: "aa" });
    expect(w.store.pendings.step).toEqual({ hash: "aa" });
  });

  it("does nothing for a confirmed step", async () => {
    const w = world();
    w.store.records.step = { status: "confirmed", txHash: "aa", validUntil: T0 };
    await run(w, async () => {
      throw new Error("must not build");
    });
    expect(w.events).toEqual([]);
  });

  it("confirms a resumed tx that landed, without rebuilding or resubmitting", async () => {
    const w = world();
    w.store.records.step = { status: "submitted", txHash: "aa", validUntil: T0 + 600_000 };
    w.store.pendings.step = { hash: "aa" };
    w.onChain.set("aa", "valid");
    const record = await run(w, async () => {
      throw new Error("must not build");
    });
    expect(record.status).toBe("confirmed");
    expect(w.events).not.toContain("restore aa");
    expect(w.events).not.toContain("submit aa");
  });

  it("resubmits the same signed bytes of a still-valid checkpoint (crash before submit)", async () => {
    const w = world();
    w.store.records.step = { status: "signed", txHash: "aa", validUntil: T0 + 600_000 };
    w.store.pendings.step = { hash: "aa" };
    const record = await run(w, async () => {
      throw new Error("must not build");
    });
    expect(w.events.slice(0, 2)).toEqual(["restore aa", "submit aa"]);
    expect(record).toMatchObject({ status: "confirmed", txHash: "aa" });
  });

  it("rebuilds safely when the public checkpoint was never written", async () => {
    const w = world();
    const writeCheckpoint = w.store.set;
    w.store.set = () => { throw new Error("checkpoint write interrupted"); };
    await expect(run(w, async () => ({ tx: w.tx("aa"), commit: () => {} }))).rejects.toThrow(/write interrupted/);
    expect(w.store.pendings.step).toEqual({ hash: "aa" });
    expect(w.events).toEqual([]);

    w.store.set = writeCheckpoint;
    const record = await run(w, async () => ({ tx: w.tx("bb"), commit: () => {} }));
    expect(record).toMatchObject({ status: "confirmed", txHash: "bb" });
    expect(w.events).not.toContain("submit aa");
  });

  it("refuses to submit signed bytes for a different transaction than the checkpoint", async () => {
    const w = world();
    w.store.records.step = { status: "signed", txHash: "aa", validUntil: T0 + 600_000 };
    w.store.pendings.step = { hash: "bb" };
    await expect(run(w, async () => ({ skip: "must not build" }))).rejects.toThrow(/does not match checkpoint aa/);
    expect(w.events).toEqual(["restore bb"]);
  });

  it("waits out a still-valid tx whose bytes are gone, then rebuilds once it can no longer land", async () => {
    const w = world();
    const until = T0 + 60_000;
    w.store.records.step = { status: "submitted", txHash: "aa", validUntil: until };
    let builds = 0;
    const record = await run(w, async () => {
      builds++;
      // Never before the old tx is provably dead.
      expect(isPastValidity(w.now(), until, MARGIN)).toBe(true);
      return { tx: w.tx("bb", { until: w.now() + 600_000 }), commit: () => {} };
    });
    expect(builds).toBe(1);
    expect(record).toMatchObject({ status: "confirmed", txHash: "bb" });
    expect(record.abandoned).toEqual([
      { txHash: "aa", validUntil: until, reason: "not on chain after its validity ended" },
    ]);
  });

  it("rebuilds at once when the checkpoint expired long ago", async () => {
    const w = world();
    w.store.records.step = { status: "signed", txHash: "aa", validUntil: T0 - 10 * MARGIN };
    w.store.pendings.step = { hash: "aa" };
    const record = await run(w, async () => ({ tx: w.tx("bb"), commit: () => {} }));
    expect(w.events).not.toContain("restore aa"); // expired bytes are never resent
    expect(record.txHash).toBe("bb");
    expect(record.abandoned?.map((a) => a.txHash)).toEqual(["aa"]);
  });

  it("waits for the chain when the submit outcome is unknown", async () => {
    const w = world();
    const lost = Object.assign(new Error("timeout"), { code: "SUBMIT_FAILED" });
    const record = await run(w, async () => ({ tx: w.tx("aa", { submitError: lost }), commit: () => {} }));
    expect(record).toMatchObject({ status: "confirmed", txHash: "aa" });
  });

  it("stops on a ledger refusal and keeps the checkpoint for a later safe rebuild", async () => {
    const w = world();
    const refused = Object.assign(new Error("BadInputsUTxO"), { code: "REJECTED" });
    const attempt = run(w, async () => ({ tx: w.tx("aa", { land: false, submitError: refused }), commit: () => {} }));
    await expect(attempt).rejects.toThrow(/refused aa.*BadInputsUTxO.*re-run after/);
    expect(w.store.records.step).toMatchObject({ status: "signed", txHash: "aa" });
  });

  it("refuses a transaction without a validity upper bound, or unsigned", async () => {
    const w = world();
    await expect(run(w, async () => ({ tx: w.tx("aa", { until: undefined }), commit: () => {} }))).rejects.toThrow(
      /without a validity upper bound/,
    );
    await expect(run(w, async () => ({ tx: w.tx("aa", { signed: false }), commit: () => {} }))).rejects.toThrow(
      /missing signatures/,
    );
    expect(w.events).toEqual([]);
    expect(w.store.records.step).toBeUndefined();
  });

  it("records a skipped step as confirmed with its reason", async () => {
    const w = world();
    const record = await run(w, async () => ({ skip: "already registered" }));
    expect(record).toMatchObject({ status: "confirmed", txHash: null, validUntil: null, note: "already registered" });
  });

  it("fails loudly when the tx landed with a failed script", async () => {
    const w = world();
    w.store.records.step = { status: "submitted", txHash: "aa", validUntil: T0 + 600_000 };
    w.onChain.set("aa", "invalid");
    await expect(run(w, async () => ({ skip: "x" }))).rejects.toThrow(/failed script/);
  });

  it("tolerates transient indexer errors while polling", async () => {
    const w = world({ failStatusCalls: 3 });
    const record = await run(w, async () => ({ tx: w.tx("aa"), commit: () => {} }));
    expect(record.status).toBe("confirmed");
  });
});
