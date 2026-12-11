import { deserializeAddress } from "@meshsdk/core";
import type { Credential } from "@contracts-library/meshjs";
import type { ScheduleInput } from "cadence-off-chain";

import { adaToLovelace } from "./format";

// The /create form: editable schedule rows, presets, CSV import, and their
// conversion into the `ScheduleInput`s the certified batch builder takes.
// Times are typed and shown in UTC. Amounts are ADA.

export const MAX_SCHEDULES = 20; // spec §8: one certified transaction
export const DAY = 86_400_000;

export type DraftRow = {
  id: string;
  beneficiary: string;
  amountAda: string;
  /** "YYYY-MM-DDTHH:mm" in UTC. */
  start: string;
  cliff: string;
  end: string;
  revocable: boolean;
  /** Optional explicit recovery time; otherwise end + the batch's recovery window. */
  recovery?: string;
};

export type RowError = { row: number; field: keyof DraftRow | "row"; message: string };

let nextId = 0;
export const newRowId = () => `row-${Date.now().toString(36)}-${(nextId++).toString(36)}`;

const pad = (n: number) => String(n).padStart(2, "0");

/** A POSIX ms time as the "YYYY-MM-DDTHH:mm" value of a UTC datetime input. */
export function toUtcInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** "YYYY-MM-DD", "YYYY-MM-DDTHH:mm[:ss]" (read as UTC) or a full ISO time with a zone -> POSIX ms. */
export function parseUtc(value: string): number | null {
  const v = value.trim();
  let ms: number;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) ms = Date.parse(`${v}T00:00:00Z`);
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(v)) ms = Date.parse(`${v.replace(" ", "T")}${v.length === 16 ? ":00" : ""}Z`);
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) ms = Date.parse(v);
  else return null;
  return Number.isFinite(ms) ? ms : null;
}

export function addMonthsUtc(ms: number, months: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes());
}

const startOfDayUtc = (ms: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

export type PresetKey = "team" | "investor" | "contractor" | "quick";

export const PRESETS: { key: Exclude<PresetKey, "quick">; title: string; detail: string }[] = [
  { key: "team", title: "Team grant", detail: "4 years, 1-year cliff, revocable" },
  { key: "investor", title: "Investor lockup", detail: "18 months, 6-month cliff, irrevocable" },
  { key: "contractor", title: "Contractor", detail: "6 months, 1-month cliff, revocable" },
];

/** Rows for a preset, starting today (UTC), paying `beneficiary`. */
export function presetRows(key: PresetKey, now: number, beneficiary: string): DraftRow[] {
  const today = startOfDayUtc(now);
  const row = (amountAda: string, start: number, cliff: number, end: number, revocable: boolean): DraftRow => ({
    id: newRowId(),
    beneficiary,
    amountAda,
    start: toUtcInput(start),
    cliff: toUtcInput(cliff),
    end: toUtcInput(end),
    revocable,
  });
  switch (key) {
    case "team":
      return [row("10", today, addMonthsUtc(today, 12), addMonthsUtc(today, 48), true)];
    case "investor":
      return [row("10", today, addMonthsUtc(today, 6), addMonthsUtc(today, 18), false)];
    case "contractor":
      return [row("5", today, addMonthsUtc(today, 1), addMonthsUtc(today, 6), true)];
    case "quick": {
      // Minute precision, so the first schedule's cliff is safely in the past
      // and the second's start is not ahead of the chain's clock.
      const minute = Math.floor(now / 60_000) * 60_000;
      return [
        // Cliff already passed: part of it is claimable right away.
        row("5", minute - 30 * DAY, minute - 60 * 60_000, minute + 30 * DAY, false),
        // Cliff a week out, revocable: revoke it before the cliff to see a full refund.
        row("5", minute - 60_000, minute + 7 * DAY, minute + 90 * DAY, true),
      ];
    }
  }
}

/** The payment credential of a Preprod (testnet) address. */
export function credentialOfAddress(address: string): Credential | null {
  const a = address.trim();
  if (!/^addr_test1[02-9ac-hj-np-z]+$/.test(a)) return null;
  try {
    const { pubKeyHash, scriptHash } = deserializeAddress(a);
    if (scriptHash) return { kind: "script", hash: scriptHash };
    if (pubKeyHash) return { kind: "key", hash: pubKeyHash };
  } catch {
    return null;
  }
  return null;
}

/**
 * Convert rows into schedules locked by `locker`, revocable rows revoked by
 * the same credential. Checks what `batch_cert` checks on chain
 * (start <= cliff < end < recovery, a positive amount) plus the address.
 */
export function toSchedules(
  rows: readonly DraftRow[],
  opts: { locker: Credential; recoveryDays: number },
): { schedules: ScheduleInput[]; errors: RowError[] } {
  const errors: RowError[] = [];
  const schedules: ScheduleInput[] = [];
  if (rows.length === 0) errors.push({ row: 0, field: "row", message: "Add at least one schedule." });
  if (rows.length > MAX_SCHEDULES) {
    errors.push({ row: 0, field: "row", message: `A certified batch holds at most ${MAX_SCHEDULES} schedules (one transaction). Split the list.` });
  }
  if (!Number.isInteger(opts.recoveryDays) || opts.recoveryDays < 1 || opts.recoveryDays > 3650) {
    errors.push({ row: 0, field: "row", message: "The recovery window must be a whole number of days between 1 and 3650." });
  }
  rows.forEach((r, i) => {
    const row = i + 1;
    const fail = (field: RowError["field"], message: string) => errors.push({ row, field, message });
    const beneficiary = credentialOfAddress(r.beneficiary);
    if (!beneficiary) fail("beneficiary", "Enter a Preprod address (addr_test1…).");
    const lovelace = adaToLovelace(r.amountAda);
    if (lovelace === null || lovelace <= 0n) fail("amountAda", "Enter a positive ADA amount with at most 6 decimals.");
    const start = parseUtc(r.start);
    const cliff = parseUtc(r.cliff);
    const end = parseUtc(r.end);
    if (start === null) fail("start", "Enter a start date (UTC).");
    if (cliff === null) fail("cliff", "Enter a cliff date (UTC).");
    if (end === null) fail("end", "Enter an end date (UTC).");
    if (start === null || cliff === null || end === null) return;
    const recovery = r.recovery ? parseUtc(r.recovery) : end + opts.recoveryDays * DAY;
    if (recovery === null) return fail("recovery", "Enter a recovery date (UTC).");
    if (!(start <= cliff)) fail("cliff", "The cliff cannot be before the start.");
    if (!(cliff < end)) fail("end", "The end must be after the cliff.");
    if (!(end < recovery)) fail("recovery", "Recovery must be after the end.");
    if (beneficiary && lovelace !== null && lovelace > 0n && start <= cliff && cliff < end && end < recovery) {
      schedules.push({
        beneficiary,
        locker: opts.locker,
        revoker: r.revocable ? opts.locker : null,
        vesting: [{ policyId: "", assetName: "", total: lovelace }],
        startTime: start,
        cliffTime: cliff,
        endTime: end,
        recoveryTime: recovery,
      });
    }
  });
  return { schedules: errors.length === 0 ? schedules : [], errors };
}

// ------------------------------------------------------------------ CSV

export const CSV_COLUMNS = ["beneficiary", "amount_ada", "start_utc", "cliff_utc", "end_utc", "revocable", "recovery_utc"] as const;

export const CSV_TEMPLATE =
  `${CSV_COLUMNS.join(",")}\r\n` +
  "addr_test1qpw7rsrffp6lqf6uawqe323nny0v3lh6v9rl79e50rrpyc3xa26m8ygfnzvwmma44thcuajc85mvldhka98lynh4h2jq867gcd,10,2027-01-01,2028-01-01,2031-01-01,true,\r\n";

/** RFC 4180 rows: quoted fields, doubled quotes, CRLF or LF. */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ""));
}

/** Rows from a CSV with the CSV_COLUMNS header (recovery_utc optional). */
export function rowsFromCsv(text: string): { rows: DraftRow[]; errors: string[] } {
  const [header, ...lines] = parseCsvRows(text.replace(/^﻿/, ""));
  if (!header) return { rows: [], errors: ["The file is empty."] };
  const names = header.map((h) => h.trim().toLowerCase());
  const index = Object.fromEntries(CSV_COLUMNS.map((c) => [c, names.indexOf(c)])) as Record<(typeof CSV_COLUMNS)[number], number>;
  const missing = CSV_COLUMNS.filter((c) => c !== "recovery_utc" && index[c] < 0);
  if (missing.length > 0) return { rows: [], errors: [`Missing column(s): ${missing.join(", ")}. Expected: ${CSV_COLUMNS.join(", ")}.`] };
  const errors: string[] = [];
  const rows: DraftRow[] = [];
  lines.forEach((cells, i) => {
    const get = (c: (typeof CSV_COLUMNS)[number]) => (index[c] >= 0 ? (cells[index[c]] ?? "").trim() : "");
    const revocable = get("revocable").toLowerCase();
    if (!["true", "false", "yes", "no", "1", "0"].includes(revocable)) {
      errors.push(`Line ${i + 2}: revocable must be true or false.`);
    }
    const toInput = (value: string) => {
      const ms = parseUtc(value);
      return ms === null ? value : toUtcInput(ms);
    };
    const recovery = get("recovery_utc");
    rows.push({
      id: newRowId(),
      beneficiary: get("beneficiary"),
      amountAda: get("amount_ada"),
      start: toInput(get("start_utc")),
      cliff: toInput(get("cliff_utc")),
      end: toInput(get("end_utc")),
      revocable: ["true", "yes", "1"].includes(revocable),
      ...(recovery ? { recovery: toInput(recovery) } : {}),
    });
  });
  if (rows.length > MAX_SCHEDULES) errors.push(`The file has ${rows.length} schedules; a batch holds at most ${MAX_SCHEDULES}.`);
  return { rows: errors.length === 0 ? rows : [], errors };
}
