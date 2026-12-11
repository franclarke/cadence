import type { BuiltTx } from "@meshsdk/core";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { formatDuration, formatUtc, lovelaceToAda } from "../lib/format";
import { describeError, signOnPreprod } from "../lib/tx";
import { Notice, TxLink, useNow } from "./ui";

export type Review = {
  built: BuiltTx;
  /** What the transaction does, computed from the built transaction itself. */
  summary: ReactNode;
  /** The validity upper bound: past it the ledger refuses the transaction. */
  expiresAt?: number;
  /** Difference between the observed Preprod tip time and the browser clock. */
  clockOffset?: number;
  /** Shown once included (e.g. where to see the result). */
  done?: ReactNode;
};

type Step =
  | { s: "idle" }
  | { s: "building" }
  | { s: "review"; review: Review }
  | { s: "signing"; review: Review }
  | { s: "submitting"; review: Review }
  | { s: "pending"; review: Review; checking: boolean; message?: string; canResend: boolean }
  | { s: "done"; review: Review }
  | { s: "scriptFailed"; review: Review }
  | { s: "error"; message: string };

/**
 * Build → review → sign → submit. The review shows the very transaction the
 * wallet signs (no rebuild between them). A transaction with an upper bound
 * cannot be signed within 30 s of it; build it again instead.
 */
export function TxFlow({
  action,
  build,
  disabled,
  disabledReason,
  onConfirmed,
  onPendingChange,
}: {
  action: string;
  build: () => Promise<Review>;
  disabled?: boolean;
  disabledReason?: string;
  onConfirmed?: (txHash: string) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const [step, setStep] = useState<Step>({ s: "idle" });
  const now = useNow(1000);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const label = action[0]!.toUpperCase() + action.slice(1);

  useEffect(() => {
    headingRef.current?.focus();
  }, [step.s]);

  const startBuild = async () => {
    setStep({ s: "building" });
    try {
      setStep({ s: "review", review: await build() });
    } catch (error) {
      setStep({ s: "error", message: describeError(error) });
    }
  };

  const checkInclusion = async (review: Review, canResend: boolean) => {
    setStep({ s: "pending", review, checking: true, canResend });
    try {
      await review.built.awaitInclusion();
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "SCRIPT_FAILED") {
        setStep({ s: "scriptFailed", review });
        onPendingChange?.(false);
      } else {
        setStep({ s: "pending", review, canResend, checking: false, message: "Preprod has not confirmed this transaction yet." });
      }
      return;
    }
    setStep({ s: "done", review });
    onConfirmed?.(review.built.txHash);
    onPendingChange?.(false);
  };

  const submit = async (review: Review) => {
    setStep({ s: "submitting", review });
    try {
      await review.built.submit();
    } catch (error) {
      setStep({ s: "pending", review, checking: false, canResend: true, message: describeError(error) });
      return;
    }
    await checkInclusion(review, false);
  };

  const sign = async (review: Review) => {
    if (disabled || (review.expiresAt !== undefined && review.expiresAt - (Date.now() + (review.clockOffset ?? 0)) < 30_000)) return;
    onPendingChange?.(true);
    setStep({ s: "signing", review });
    try {
      await signOnPreprod(review.built);
    } catch (error) {
      setStep({ s: "error", message: describeError(error) });
      onPendingChange?.(false);
      return;
    }
    await submit(review);
  };

  if (step.s === "idle" || step.s === "building") {
    return (
      <div className="txflow">
        <button type="button" className="btn btn-primary" onClick={startBuild} disabled={disabled || step.s === "building"}>
          {step.s === "building" ? "Building on Preprod…" : `Review ${action}`}
        </button>
        {disabled && disabledReason && <p className="muted small">{disabledReason}</p>}
      </div>
    );
  }

  if (step.s === "submitting" || step.s === "pending") {
    const message = step.s === "pending" ? step.message : undefined;
    const checking = step.s === "submitting" || step.checking;
    const canResend = step.s === "pending" && step.canResend;
    return (
      <div className="txflow">
        <h4 ref={headingRef} tabIndex={-1} className="txflow-title">
          {step.s === "submitting" ? "Sending to Preprod" : "Awaiting Preprod confirmation"}
        </h4>
        <Notice tone={message ? "warning" : "info"} title={`Transaction ${message ? "status unconfirmed" : "in progress"}`}>
          <p><TxLink hash={step.review.built.txHash} /></p>
          {message && <p>{message}</p>}
        </Notice>
        {step.s === "pending" && (
          <div className="btn-row">
            <button type="button" className="btn" onClick={() => checkInclusion(step.review, canResend)} disabled={checking}>
              {checking ? "Checking Preprod…" : "Check confirmation"}
            </button>
            {canResend && (
              <button type="button" className="btn" onClick={() => submit(step.review)} disabled={checking}>
                Resend the same transaction
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  if (step.s === "done" || step.s === "scriptFailed") {
    const confirmed = step.s === "done";
    return (
      <div className="txflow">
        <h4 ref={headingRef} tabIndex={-1} className="txflow-title">
          {confirmed ? "Confirmed on Preprod" : "Script failed on Preprod"}
        </h4>
        <Notice tone={confirmed ? "success" : "danger"} title={confirmed ? `${label} confirmed` : "Preprod consumed the collateral"}>
          <p>Transaction <TxLink hash={step.review.built.txHash} /></p>
          {confirmed && step.review.done}
        </Notice>
        <button type="button" className="btn-text" onClick={() => setStep({ s: "idle" })}>
          Close
        </button>
      </div>
    );
  }

  if (step.s === "error") {
    return (
      <div className="txflow">
        <h4 ref={headingRef} tabIndex={-1} className="txflow-title">
          {label} not submitted
        </h4>
        <Notice tone="danger" title="Something stopped the transaction">
          <p>{step.message}</p>
        </Notice>
        <div className="btn-row">
          <button type="button" className="btn" onClick={startBuild} disabled={disabled}>
            Build again
          </button>
          <button type="button" className="btn-text" onClick={() => setStep({ s: "idle" })}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  const { review } = step;
  const remaining = review.expiresAt !== undefined ? review.expiresAt - (now + (review.clockOffset ?? 0)) : undefined;
  const expired = remaining !== undefined && remaining < 30_000;
  return (
    <div className="txflow txflow-review">
      <h4 ref={headingRef} tabIndex={-1} className="txflow-title">
        Review {action}
      </h4>
      <div className="txflow-summary">{review.summary}</div>
      <dl className="kv">
        <dt>Network fee</dt>
        <dd className="num">{lovelaceToAda(review.built.fee)} ADA</dd>
        <dt>Transaction</dt>
        <dd className="mono">{review.built.txHash.slice(0, 16)}…</dd>
        {review.expiresAt !== undefined && (
          <>
            <dt>Valid until</dt>
            <dd className="num">
              {formatUtc(review.expiresAt, { seconds: true })} ({remaining !== undefined && remaining > 0 ? `${formatDuration(remaining)} left` : "expired"})
            </dd>
          </>
        )}
      </dl>
      {expired && (
        <Notice tone="warning" title="This preview is about to expire">
          Build a new transaction to get a fresh validity bound.
        </Notice>
      )}
      <div className="btn-row">
        {expired && step.s !== "signing" ? (
          <button type="button" className="btn btn-primary" onClick={startBuild} disabled={disabled}>
            Build again
          </button>
        ) : (
          <button type="button" className="btn btn-primary" onClick={() => sign(review)} disabled={disabled || step.s === "signing"}>
            {step.s === "signing" ? "Waiting for your wallet…" : "Sign and submit"}
          </button>
        )}
        <button type="button" className="btn-text" onClick={() => setStep({ s: "idle" })} disabled={step.s === "signing"}>
          Cancel
        </button>
      </div>
      <p className="muted small">
        Before your wallet is asked to sign, every input is checked on Preprod. The wallet signs this exact transaction.
      </p>
    </div>
  );
}
