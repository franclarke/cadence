// Display helpers. Amounts are kept as bigint per unit and never summed across
// units; lovelace is shown in ADA (6 decimals), other units as raw integers.

export const LOVELACE = "lovelace";

const trimZeros = (s: string) => s.replace(/\.?0+$/, "");

/** `1234567` lovelace -> "1.234567"; `-5` -> "-0.000005". */
export function lovelaceToAda(lovelace: bigint, { fixed = false }: { fixed?: boolean } = {}): string {
  const negative = lovelace < 0n;
  const abs = negative ? -lovelace : lovelace;
  const whole = (abs / 1_000_000n).toLocaleString("en-US");
  const frac = (abs % 1_000_000n).toString().padStart(6, "0");
  const text = fixed ? `${whole}.${frac}` : trimZeros(`${whole}.${frac}`);
  return negative ? `-${text}` : text;
}

/** Parse a user-typed ADA amount ("12", "0.5", "1,000.25") into lovelace; null if invalid. */
export function adaToLovelace(input: string): bigint | null {
  const text = input.trim().replace(/,/g, "");
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(text);
  if (!m) return null;
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

/** Readable name of a native asset unit (policy id + hex name). */
export function unitLabel(unit: string): string {
  if (unit === LOVELACE) return "ADA";
  const name = unit.slice(56);
  const ascii = hexToPrintable(name);
  return `${ascii ?? (name ? `${name.slice(0, 8)}…` : "token")} (${unit.slice(0, 8)}…)`;
}

function hexToPrintable(hex: string): string | null {
  if (!hex || hex.length % 2 !== 0) return null;
  let out = "";
  for (let i = 0; i < hex.length; i += 2) {
    const code = parseInt(hex.slice(i, i + 2), 16);
    if (code < 0x20 || code > 0x7e) return null;
    out += String.fromCharCode(code);
  }
  return out;
}

/** An amount of `unit` with its unit: "12.5 ADA" or "1,000 TOKEN (abcd1234…)". */
export function formatAmount(quantity: bigint, unit: string): string {
  return unit === LOVELACE ? `${lovelaceToAda(quantity)} ADA` : `${quantity.toLocaleString("en-US")} ${unitLabel(unit)}`;
}

/** The number alone, for tabular cells. */
export function formatQuantity(quantity: bigint, unit: string): string {
  return unit === LOVELACE ? lovelaceToAda(quantity) : quantity.toLocaleString("en-US");
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-12-11 00:23 UTC" */
export function formatUtc(ms: number, { seconds = false }: { seconds?: boolean } = {}): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "invalid date";
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}${seconds ? `:${pad(d.getUTCSeconds())}` : ""}`;
  return `${date} ${time} UTC`;
}

/** "2026-12-11" */
export function formatUtcDate(ms: number): string {
  return formatUtc(ms).slice(0, 10);
}

/** ISO 8601 in UTC, to the second, for CSV. */
export function isoUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** "3d 4h", "5h 12m", "42s"; for countdowns. Non-positive durations read "now". */
export function formatDuration(ms: number): string {
  if (ms <= 0) return "now";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d >= 1) return `${d}d ${h}h`;
  if (h >= 1) return `${h}h ${m}m`;
  if (m >= 1) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

/** "add9bd…6c0" */
export function shortHash(hash: string, head = 8, tail = 6): string {
  return hash.length <= head + tail + 1 ? hash : `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

export const refOf = (r: { txHash: string; outputIndex: number }) => `${r.txHash}#${r.outputIndex}`;
