import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { addressUrl, txUrl, txUrlAlt } from "../lib/deployment";
import { shortHash } from "../lib/format";

export function ExternalLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={className}>
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/** A transaction hash linked to two Preprod explorers. */
export function TxLink({ hash, label }: { hash: string; label?: string }) {
  return (
    <span className="txlink">
      <ExternalLink href={txUrl(hash)} className="mono">
        {label ?? shortHash(hash)}
      </ExternalLink>
      <ExternalLink href={txUrlAlt(hash)} className="txlink-alt">
        Cardanoscan
      </ExternalLink>
    </span>
  );
}

export function AddressLink({ address, head = 12, tail = 8 }: { address: string; head?: number; tail?: number }) {
  return (
    <ExternalLink href={addressUrl(address)} className="mono">
      {shortHash(address, head, tail)}
    </ExternalLink>
  );
}

/** A hash in mono, shortened, with a copy button that announces the copy. */
export function Hash({ value, head = 10, tail = 8, copy = true }: { value: string; head?: number; tail?: number; copy?: boolean }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const onCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard denied: the full value is still selectable in the title.
    }
  }, [value]);
  return (
    <span className="hash">
      <span className="mono" title={value}>
        {shortHash(value, head, tail)}
      </span>
      {copy && (
        <button type="button" className="btn-text" onClick={onCopy} aria-label={`Copy ${value}`}>
          {copied ? "Copied" : "Copy"}
        </button>
      )}
      <span className="sr-only" aria-live="polite">
        {copied ? "Copied to clipboard" : ""}
      </span>
    </span>
  );
}

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

export function Badge({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Notice({
  tone = "info",
  title,
  children,
  action,
}: {
  tone?: Tone;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  const urgent = tone === "danger" || tone === "warning";
  return (
    <div className={`notice notice-${tone}`} role={urgent ? "alert" : "status"}>
      <div>
        <p className="notice-title">{title}</p>
        {children && <div className="notice-body">{children}</div>}
      </div>
      {action && <div className="notice-action">{action}</div>}
    </div>
  );
}

export function Loading({ children }: { children: ReactNode }) {
  return (
    <p className="loading" role="status" aria-live="polite">
      <span className="loading-bar" aria-hidden="true" />
      {children}
    </p>
  );
}

/** Re-renders every `ms` and returns the local clock. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

export type Async<T> =
  | { status: "idle" }
  | { status: "loading"; previous?: T }
  | { status: "ok"; value: T }
  | { status: "error"; error: unknown; previous?: T };

/** Run `load` whenever `key` changes; `reload()` runs it again. Stale answers are dropped. */
export function useAsync<T>(load: (() => Promise<T>) | null, key: string, keepPrevious = false): [Async<T>, () => void] {
  const [state, setState] = useState<Async<T>>({ status: "idle" });
  const [attempt, setAttempt] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const lastSuccess = useRef<{ key: string; value: T }>(undefined);
  useEffect(() => {
    const run = loadRef.current;
    if (!run) {
      setState({ status: "idle" });
      return;
    }
    let live = true;
    const previous = keepPrevious && lastSuccess.current?.key === key ? lastSuccess.current.value : undefined;
    setState({ status: "loading", previous });
    run().then(
      (value) => {
        if (!live) return;
        if (keepPrevious) lastSuccess.current = { key, value };
        setState({ status: "ok", value });
      },
      (error: unknown) => live && setState({ status: "error", error, previous }),
    );
    return () => {
      live = false;
    };
  }, [key, attempt, keepPrevious]);
  return [state, useCallback(() => setAttempt((n) => n + 1), [])];
}

/** Save text as a file download. */
export function downloadText(filename: string, text: string, type = "text/csv;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
