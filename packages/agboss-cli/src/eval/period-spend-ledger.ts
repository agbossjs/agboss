import { CliError } from "../cli/errors.js";

/**
 * The period spend ledger of `gate run` (#726, decision 20): what the evals of a project spent in a window, kept as one
 * immutable record per gate run so that parallel runs and a re-run of a failed CI job (`GITHUB_RUN_ATTEMPT`) never
 * overwrite each other. A run first writes a **reservation** — the most its eval stage may spend, its own meter clamped to
 * what the period has left — and settles it once the stage ends with what it spent. A run that never settles (a crash, a
 * kill, `SIGKILL` included) keeps its whole reservation in the sum: the ledger never counts less than was spent. Every
 * record is created, never replaced (`create-only` in the store); an unreadable record blocks, never reads as zero.
 */

export const SPEND_RECORD_KIND = "agboss.eval-spend";
export const SPEND_RECORD_SCHEMA_VERSION = 1;

/** A reservation before the stage runs, or the settlement after. */
export type SpendPhase = "reserved" | "settled";

/** One record of the ledger. */
export interface SpendRecord {
  readonly kind: typeof SPEND_RECORD_KIND;
  readonly schemaVersion: typeof SPEND_RECORD_SCHEMA_VERSION;
  /** The gate's trigger. */
  readonly gate: string;
  /** One per `gate run` process: a reservation and its settlement share it. */
  readonly invocation: string;
  readonly phase: SpendPhase;
  /** When the run reserved, ISO 8601 UTC: the window a run counts in is the one its reservation fell in. */
  readonly reservedAt: string;
  /** CI's run id and attempt (`GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`); `local` and 1 elsewhere. */
  readonly runId: string;
  readonly attempt: number;
  readonly spentUsd: number;
  readonly spentTokens: number;
}

/** Where records are kept: created once (a second create of a key fails), listed by a prefix, read whole. */
export interface SpendStore {
  /** Creates `key`; throws when it exists. */
  create(key: string, body: string): Promise<void>;
  /** The keys under `prefix`, any order. */
  keys(prefix: string): Promise<readonly string[]>;
  /** The body of `key`; undefined when there is none. */
  read(key: string): Promise<string | undefined>;
}

/** `calendar-day | calendar-week | calendar-month` (UTC) or a rolling `48h` / `7d`. */
export type SpendWindow = string;

/** A limit per period, its spend in USD. */
export interface PeriodCap {
  /** `gates.<trigger>.maxSpendPerPeriod` counts that gate's runs; `eval.maxSpendPerPeriod` every gate's. */
  readonly scope: "gate" | "project";
  readonly maxSpendUsd?: number;
  readonly maxTokens?: number;
  readonly window: SpendWindow;
}

const HOUR_MS = 3_600_000;

/** The first instant of the window that holds `now`. */
export function windowStartOf(window: SpendWindow, now: Date): Date {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  if (window === "calendar-day") return new Date(Date.UTC(year, month, day));
  if (window === "calendar-month") return new Date(Date.UTC(year, month, 1));
  if (window === "calendar-week")
    // ISO weeks start on Monday: Sunday (0) is 6 days after it
    return new Date(Date.UTC(year, month, day - ((now.getUTCDay() + 6) % 7)));
  const amount = Number(window.slice(0, -1));
  const hours = window.endsWith("d") ? amount * 24 : amount;
  return new Date(now.getTime() - hours * HOUR_MS);
}

/** `YYYY-MM` of an instant: the folder its records go in. */
export const monthOf = (at: Date): string => at.toISOString().slice(0, 7);

/** Every month folder from `from` to `to`, both included. */
export function monthsBetween(from: Date, to: Date): readonly string[] {
  const months: string[] = [];
  const at = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
  while (at.getTime() <= to.getTime()) {
    months.push(monthOf(at));
    at.setUTCMonth(at.getUTCMonth() + 1);
  }
  return months;
}

/** A segment of a key: CI's ids are digits, anything else is folded to `_`. */
const segmentOf = (text: string): string => text.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 64);

/** `20261213T104700123Z`: an instant as a key sorts and every store accepts it. */
const compactOf = (at: Date): string => at.toISOString().replace(/[-:.]/gu, "");

/** `<prefix>/<YYYY-MM>/<ts>-<runId>-attempt-<n>-<invocation>-<phase>.json`. */
export function keyOf(prefix: string, record: SpendRecord): string {
  const reservedAt = new Date(record.reservedAt);
  const name = [
    compactOf(reservedAt),
    segmentOf(record.runId),
    `attempt-${String(record.attempt)}`,
    segmentOf(record.invocation),
    record.phase,
  ].join("-");
  return `${prefix}/${monthOf(reservedAt)}/${name}.json`;
}

const unreadable = (key: string, why: string): CliError =>
  new CliError(
    "eval-blocked",
    "eval.spend-ledger-unavailable",
    `the period spend ledger cannot be read (${key}: ${why}): a ledger that cannot be summed never reads as zero`,
  );

const isCount = (value: unknown): value is number =>
  Number.isFinite(value) && (value as number) >= 0;

/** A record as read, or the refusal that names it. */
export function recordOf(key: string, body: string): SpendRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw unreadable(key, "not JSON");
  }
  if (!isRecord(parsed as Partial<SpendRecord> | null))
    throw unreadable(
      key,
      `not an ${SPEND_RECORD_KIND} record of version ${String(SPEND_RECORD_SCHEMA_VERSION)}`,
    );
  return parsed as SpendRecord;
}

/** Every field a record must hold, each of its kind. */
const RECORD_CHECKS: readonly ((record: Partial<SpendRecord>) => boolean)[] = [
  (record) => record.kind === SPEND_RECORD_KIND,
  (record) => record.schemaVersion === SPEND_RECORD_SCHEMA_VERSION,
  (record) => typeof record.gate === "string",
  (record) => typeof record.invocation === "string",
  (record) => record.phase === "reserved" || record.phase === "settled",
  (record) =>
    typeof record.reservedAt === "string" && Number.isFinite(Date.parse(record.reservedAt)),
  (record) => isCount(record.spentUsd) && isCount(record.spentTokens),
];

const isRecord = (record: Partial<SpendRecord> | null): boolean =>
  record !== null && RECORD_CHECKS.every((check) => check(record));

/** Every record of the months that hold the window's start up to now. */
export async function readLedger(
  store: SpendStore,
  prefix: string,
  from: Date,
  now: Date,
): Promise<readonly SpendRecord[]> {
  const records: SpendRecord[] = [];
  for (const month of monthsBetween(from, now)) {
    const keys = await store.keys(`${prefix}/${month}/`);
    for (const key of keys) {
      const body = await store.read(key);
      if (body === undefined) throw unreadable(key, "listed and then gone");
      records.push(recordOf(key, body));
    }
  }
  return records;
}

/** What one run counts for: its settlement where there is one, else its reservation. */
interface RunSpend {
  readonly gate: string;
  readonly reservedAt: number;
  readonly usd: number;
  readonly tokens: number;
}

function runsOf(records: readonly SpendRecord[]): readonly RunSpend[] {
  const byInvocation = new Map<string, SpendRecord>();
  for (const record of records) {
    // a settlement wins over its reservation (each phase of a run is created once: its key names the phase)
    if (!byInvocation.has(record.invocation) || record.phase === "settled")
      byInvocation.set(record.invocation, record);
  }
  return [...byInvocation.values()].map((one) => ({
    gate: one.gate,
    reservedAt: Date.parse(one.reservedAt),
    usd: one.spentUsd,
    tokens: one.spentTokens,
  }));
}

/** What the runs in a cap's window spent: the gate's own runs for a gate's cap, every run for the project's. */
export function spentIn(
  records: readonly SpendRecord[],
  cap: PeriodCap,
  gate: string,
  now: Date,
): { readonly usd: number; readonly tokens: number } {
  const from = windowStartOf(cap.window, now).getTime();
  const counted = runsOf(records).filter(
    (one) => one.reservedAt >= from && (cap.scope === "project" || one.gate === gate),
  );
  return {
    usd: counted.reduce((sum, one) => sum + one.usd, 0),
    tokens: counted.reduce((sum, one) => sum + one.tokens, 0),
  };
}

/** The earliest window start of every cap: the months the ledger is read from. */
export const earliestStartOf = (caps: readonly PeriodCap[], now: Date): Date =>
  new Date(Math.min(...caps.map((cap) => windowStartOf(cap.window, now).getTime())));

/** How much a cap leaves: `Infinity` for a limit it does not set. */
export function remainingOf(
  cap: PeriodCap,
  spent: { readonly usd: number; readonly tokens: number },
): { readonly usd: number; readonly tokens: number } {
  return {
    usd: cap.maxSpendUsd === undefined ? Infinity : cap.maxSpendUsd - spent.usd,
    tokens: cap.maxTokens === undefined ? Infinity : cap.maxTokens - spent.tokens,
  };
}

/** The failure that stops a gate run at $0: a period limit has nothing left, or two runs reserved past it at once. */
export const periodExceeded = (message: string): CliError =>
  new CliError("eval-blocked", "eval.period-budget-exceeded", message);
