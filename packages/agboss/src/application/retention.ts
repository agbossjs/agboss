import { EXECUTION_LEASE } from "../app/lease-fence.js";
import {
  DEFAULT_STREAM_EVENTS,
  isStreamField,
  streamRetentionOf,
  streamRetentionProblem,
  type ExecutionStreamRetention,
} from "./retention-stream.js";
export { StreamRetention } from "./retention-stream.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { days, hours, ms, Ttl, type Milliseconds } from "../units/index.js";
import { shownValueOf } from "../core/shown-value.js";

/**
 * `@Application({ retention })` (#834): how long each kind of row the application keeps stays
 * after it is done with, every one removed by the recovery sweep on the `Clock` — the one place a
 * retention is set. The rows of `Idempotency` are not here: each call names its own `ttl`
 * (#1317), kept as the row's `expires_at`. Sizes and timeouts stay with their call (`maxResultSize`,
 * `timeout`). Each is a positive duration (`[application.retention-invalid]`); the fencing one —
 * `costLedgerEntries` — above the lease's 30 s, so a late zombie or a retried write is still
 * refused, never let through.
 */
export interface RetentionOptions {
  /**
   * A resolved pause record (`Taken`, `Cancelled`) after it was resolved (#267 S107): within it a
   * late answer gets `NotPausedError`, after it `PauseError.UnknownPause`. A pending pause is never
   * removed. Default `hours(24)`.
   */
  readonly pauseRecords?: Milliseconds;
  /**
   * The history of each root execution after it ended (#401) — its `ExecutionHistoryRecord`, masked
   * like its traces, saved in the `ExecutionHistoryRepository` when its tree rests or ends and read
   * by `agboss executions export`. A workflow's shorter `historyTtl` applies before it (#1318). On the built-in in-memory store it warns
   * `[application.in-memory-execution-history]`.
   *
   * @defaultValue unset: **nothing is kept** — unlike every other retention, the safe default for
   * personal data.
   */
  readonly executionRecords?: Milliseconds;
  /**
   * A row of the audit log after it happened (#501): every takeover of a tree's lease and every
   * step handed over, written to the `ExecutionAuditLogRepository` whatever `executionRecords`
   * says, read by `app.auditLogOf`. Default `hours(24)`.
   */
  readonly auditLog?: Milliseconds;
  /**
   * An entry of the cost ledger after its spend was made (#771, `CostLedgerRepository`): every
   * tallied spend is an entry under its `ledgerId` so that a write retried after a lost answer
   * counts once; older entries are pruned (the counters never), and a write retried later than this
   * is refused (`StoreError.LedgerEntryExpired`), never counted twice. Above the lease. Default
   * `hours(24)`.
   */
  readonly costLedgerEntries?: Milliseconds;
  /**
   * How long a memory thread may sit idle before the sweep removes it (#1030): a thread — its records, summaries,
   * owners and pause answers — whose last turn is older, never a thread of a live or paused tree. The fallback
   * for every workflow with no `@Memory` of its own: the `ttl` of a workflow's own memory (a duration, or
   * `Ttl.Forever`, its default) wins. Counted on the business clock. `Ttl.Forever` (the default): idle threads are kept.
   */
  readonly idleThreadTtl?: Milliseconds | Ttl.Forever;
  /**
   * How long an ended execution record keeps its heavy payloads (`input`, `output`, `scope`, `steps`, `toolCalls`,
   * `retrievals`, `children`, `pauses`, `compensations`, `contexts`, `auditLog`, `outboundCalls`) before the
   * recovery sweep strips them in bounded batches (`payloadCompacted: true`), keeping headers, paths, spend,
   * errors, feedback, anomaly marks and compacted memory summaries (#865 AC1, decisions 35 & 114). Opt-in:
   * `Ttl.Forever` (the default, or unset) never compacts payloads; recommended `hours(72)` (at least
   * `gates.schedule.eval.every`, else `agboss gate check` warns `[retention.compaction-shorter-than-schedule]`).
   * Counted on the business clock.
   */
  readonly fullPayloadGraceWindow?: Milliseconds | Ttl.Forever;
  /**
   * The `runTtl` of every workflow with no `@Memory` that sets none of its own (#1661): how long a finished run
   * and the rows of its tree that nothing else keeps (its lease, fence, execution ids, build identity) stay
   * after it ended — a positive duration, `Ttl.None` (the run's record goes with its tree's end) or `Ttl.Forever`.
   * Without it and without the workflow's own `runTtl` a workflow with no `@Memory` is `[limits.run-ttl-required]`:
   * no default, since a default nobody chose is disk that grows by itself. `idleThreadTtl` is the older name of
   * the duration form and is read when this is not set.
   */
  readonly runTtl?: Milliseconds | Ttl;
  /**
   * How long one look of the retention sweep (every 30 s) may keep draining rows past their retention, in batches
   * of 250 and yielding the event loop between them, until a batch comes back short (all caught up) or the budget is
   * spent (#1661). From 100 ms to 10 s; default 2 s. Five looks in a row that spend all of it without catching up
   * log `retention.sweep-budget-saturated`.
   */
  readonly sweepBudgetPerTick?: Milliseconds;
  /**
   * How long the stream of an ended execution tree stays readable (`app.watchExecution`, #1613): a duration, or
   * `StreamRetention.WhenTreeEnds`. **Setting it turns the recording on** — unset (the default), or with no
   * `ExecutionStreamRepository` of the application's own listed, nothing is recorded and the model calls are made as before.
   */
  readonly executionStream?: ExecutionStreamRetention;
  /** The ring buffer of one tree's stream: a whole number from 100 to 100,000, default 10,000. */
  readonly maxStreamEventsPerTree?: number;
  /**
   * How long an online experiment that ended — promoted or aborted — and its sticky pins stay (#1665), unless the
   * experiment names its own `ttl`. A running experiment is never removed. Default `days(30)`.
   */
  readonly experiments?: Milliseconds;
}

/** The retentions an application runs with: each set one, else its default (`executionRecords` stays unset). */
export interface ApplicationRetention {
  readonly pauseRecords: Milliseconds;
  /** Unset: no root execution is kept. */
  readonly executionRecords?: Milliseconds;
  readonly auditLog: Milliseconds;
  readonly costLedgerEntries: Milliseconds;
  /** Unset: idle threads are kept (`Ttl.Forever`). */
  readonly idleThreadTtl?: Milliseconds;
  /** Unset: execution payloads are kept uncompacted (`Ttl.Forever`). */
  readonly fullPayloadGraceWindow?: Milliseconds;
  /** `runTtl` (#1661): the duration, `Ttl.None` or `Ttl.Forever`; unset = not set (a stateless workflow must set its own). */
  readonly runTtl?: Milliseconds | Ttl;
  /** The retention sweep's budget per look (#1661); default `DEFAULT_SWEEP_BUDGET`. */
  readonly sweepBudgetPerTick: Milliseconds;
  /** Unset: the stream is not recorded (unless a stream store is listed). */
  readonly executionStream?: ExecutionStreamRetention;
  readonly maxStreamEventsPerTree: number;
  readonly experiments: Milliseconds;
}

/** One look of the retention sweep drains for this long at most (#1661). */
export const DEFAULT_SWEEP_BUDGET: Milliseconds = ms(2_000);
/** The bounds of `sweepBudgetPerTick`: below the floor a batch hardly fits, above the ceiling the sweep holds the loop. */
export const SWEEP_BUDGET_BOUNDS = { min: ms(100), max: ms(10_000) } as const;

/** The defaults of every retention but `executionRecords` (unset = nothing kept). */
export const DEFAULT_RETENTION: Readonly<Omit<ApplicationRetention, "executionRecords">> =
  Object.freeze({
    pauseRecords: hours(24),
    auditLog: hours(24),
    // a pass retries a lost write at its next read of the counters, seconds later: only a pass
    // asleep for a day meets the refusal
    costLedgerEntries: hours(24),
    sweepBudgetPerTick: DEFAULT_SWEEP_BUDGET,
    maxStreamEventsPerTree: DEFAULT_STREAM_EVENTS,
    experiments: days(30),
  });

/** Every field of `RetentionOptions`: a key outside them is a typo, never a silent default. */
const RETENTION_FIELDS: readonly (keyof RetentionOptions)[] = [
  "pauseRecords",
  "executionRecords",
  "auditLog",
  "costLedgerEntries",
  "idleThreadTtl",
  "fullPayloadGraceWindow",
  "runTtl",
  "sweepBudgetPerTick",
  "executionStream",
  "maxStreamEventsPerTree",
  "experiments",
];

const FOREVER_ALLOWED: ReadonlySet<keyof RetentionOptions> = new Set([
  "idleThreadTtl",
  "fullPayloadGraceWindow",
  "runTtl",
]);

/**
 * The retentions of rows a fenced write relies on: removed sooner than the lease (30 s), a mark,
 * an intent or a ledger entry would let a zombie's late write — or a retried one — through; a
 * direct message's row (#860) would go while its reply is still being made, and a resend run again.
 */
const ABOVE_THE_LEASE: ReadonlySet<keyof RetentionOptions> = new Set(["costLedgerEntries"]);

/** `@Application({ retention })` with the defaults filled in. */
export function retentionOf(options: RetentionOptions | undefined): ApplicationRetention {
  const given = options ?? {};
  return {
    pauseRecords: given.pauseRecords ?? DEFAULT_RETENTION.pauseRecords,
    ...(given.executionRecords === undefined ? {} : { executionRecords: given.executionRecords }),
    auditLog: given.auditLog ?? DEFAULT_RETENTION.auditLog,
    costLedgerEntries: given.costLedgerEntries ?? DEFAULT_RETENTION.costLedgerEntries,
    ...(typeof given.idleThreadTtl === "number" ? { idleThreadTtl: given.idleThreadTtl } : {}),
    ...(typeof given.fullPayloadGraceWindow === "number"
      ? { fullPayloadGraceWindow: given.fullPayloadGraceWindow }
      : {}),
    ...runTtlOf(given),
    sweepBudgetPerTick: given.sweepBudgetPerTick ?? DEFAULT_RETENTION.sweepBudgetPerTick,
    ...streamRetentionOf(given),
    experiments: given.experiments ?? DEFAULT_RETENTION.experiments,
  };
}

/** `runTtl`; `idleThreadTtl`, the duration form's older name, answers where it is not set. */
const runTtlOf = (given: RetentionOptions): Pick<ApplicationRetention, "runTtl"> => {
  const runTtl = given.runTtl ?? given.idleThreadTtl;
  return runTtl === undefined ? {} : { runTtl };
};

/** What is wrong with a `sweepBudgetPerTick` that is a number, or `undefined`. */
function sweepBudgetProblem(value: number): string | undefined {
  const { min, max } = SWEEP_BUDGET_BOUNDS;
  return !(value >= min && value <= max)
    ? `is ${String(value)} ms, outside ${String(min)} ms to ${String(max)} ms`
    : undefined;
}

/**
 * The longest retention: a century. Longer, `now − retention` leaves what a `Date` holds and every
 * sweep's removal fails (or, in memory, removes nothing) — "forever" is not a duration.
 */
const MAX_RETENTION = hours(24 * 365 * 100);

/** What is wrong with a duration retention that is not `Ttl.Forever` or `Ttl.None`, or `undefined`. */
function durationProblem(field: keyof RetentionOptions, value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    return `is ${shownValueOf(value)}, not a positive duration`;
  if (value > MAX_RETENTION)
    return `is ${String(value)} ms, above a century (${String(MAX_RETENTION)} ms) — a cutoff a date cannot hold`;
  if (ABOVE_THE_LEASE.has(field) && value <= EXECUTION_LEASE)
    return `is ${String(value)} ms, not above the lease's ${String(EXECUTION_LEASE)} ms`;
  return undefined;
}

/** What is wrong with one retention, or `undefined`. */
function retentionProblem(field: keyof RetentionOptions, value: unknown): string | undefined {
  if (value === undefined || (FOREVER_ALLOWED.has(field) && value === Ttl.Forever))
    return undefined;
  if (field === "runTtl" && value === Ttl.None) return undefined;
  if (field === "sweepBudgetPerTick" && typeof value === "number") return sweepBudgetProblem(value);
  return durationProblem(field, value);
}

/** The fix: the fields named set (#904: a field's problem names that field, nothing unrelated). */
const hintOf = (...fields: readonly string[]): string =>
  `@Application({ retention: { ${fields.map((field) => `${field}: hours(24)`).join(", ")} } })`;

/** A retention renamed before 0.1.1 (#889): refused naming its new name, never a silent default. */
const RENAMED: ReadonlyMap<string, string> = new Map([
  ["leaseEvents", "the audit log's rows are kept for retention.auditLog"],
  ["meshAnswers", "how long a trusted request's answer is kept is @Mesh({ deduplicationTtl })"],
]);

/** Why a field `retentionViolations` does not know is refused: renamed, or a typo. */
const unknownFieldProblem = (field: string): string => {
  const renamed = RENAMED.get(field);
  return renamed === undefined
    ? `.${field} is not a retention (${RETENTION_FIELDS.join(", ")})`
    : `.${field} is renamed: ${renamed}`;
};

/**
 * `@Application({ retention })` (#834): an object of the known fields only (a typo is not a silent
 * default), each a positive, finite duration — the fencing ones above the lease.
 */
export function retentionViolations(application: string, options: unknown): RuleViolation[] {
  if (options === undefined) return [];
  const fail = (text: string, hint = hintOf("pauseRecords", "auditLog")): RuleViolation =>
    violation("application.retention-invalid", `its retention${text} — ${hint}`, [application]);
  if (!isPlainObject(options))
    return [fail(` is ${shownValueOf(options)}, not an object of retentions`)];
  const known = new Set<string>(RETENTION_FIELDS);
  const given = options as Readonly<Record<string, unknown>>;
  return [
    ...Object.keys(given)
      .filter((field) => !known.has(field))
      .map((field) => fail(unknownFieldProblem(field))),
    ...RETENTION_FIELDS.flatMap((field) => {
      const problem = isStreamField(field)
        ? streamRetentionProblem(field, given[field], (value) => durationProblem(field, value))
        : retentionProblem(field, given[field]);
      return problem === undefined ? [] : [fail(`.${field} ${problem}`, hintOf(field))];
    }),
  ];
}

/** An object literal (or one without a prototype): a `Map` or a class instance keeps no retentions. */
export const isPlainObject = (value: unknown): value is object =>
  typeof value === "object" &&
  value !== null &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null);

/** The retention options of before #834: where each was and where it is now. */
const MOVED: readonly { readonly key: string; readonly now: keyof RetentionOptions }[] = [
  { key: "pauseRecordRetention", now: "pauseRecords" },
  { key: "executionRecordRetention", now: "executionRecords" },
  { key: "leaseEventRetention", now: "auditLog" },
  { key: "ledgerEntryRetention", now: "costLedgerEntries" },
];

/**
 * A retention set where it was before #834 (a JavaScript caller, a cast, an options object not
 * written as a literal): refused naming where it goes now — never dropped for the default, which
 * would keep execution records, intents or mesh answers shorter than asked.
 */
export function movedRetentionViolations(application: string, options: object): RuleViolation[] {
  const given = options as Readonly<Record<string, unknown>>;
  return MOVED.flatMap(({ key, now }) => {
    if (!(key in given)) return [];
    return [
      violation(
        "application.retention-invalid",
        `its ${key} is gone — @Application({ retention: { ${now} } }) sets it now`,
        [application],
      ),
    ];
  });
}

/** How long the sweep keeps each kind of rows (`@Application({ retention })`, #834). */
/** The assembled application's retention fields, by the names the sweep reads. */
export interface AssembledRetentions {
  readonly pauseRecordRetention: Milliseconds;
  readonly executionRecordRetention?: Milliseconds;
  readonly auditLogRetention: Milliseconds;
  readonly ledgerEntryRetention: Milliseconds;
  readonly idleThreadTtl?: Milliseconds;
  readonly fullPayloadGraceWindow?: Milliseconds;
  readonly runTtl?: Milliseconds | Ttl;
  readonly sweepBudgetPerTick: Milliseconds;
  readonly executionStreamRetention?: ExecutionStreamRetention;
  readonly maxStreamEventsPerTree: number;
  readonly experimentRetention: Milliseconds;
}

export const assembledRetentionsOf = (retention: ApplicationRetention): AssembledRetentions => ({
  pauseRecordRetention: retention.pauseRecords,
  ...(retention.executionRecords === undefined
    ? {}
    : { executionRecordRetention: retention.executionRecords }),
  auditLogRetention: retention.auditLog,
  ledgerEntryRetention: retention.costLedgerEntries,
  ...(retention.idleThreadTtl === undefined ? {} : { idleThreadTtl: retention.idleThreadTtl }),
  ...(retention.fullPayloadGraceWindow === undefined
    ? {}
    : { fullPayloadGraceWindow: retention.fullPayloadGraceWindow }),
  ...(retention.runTtl === undefined ? {} : { runTtl: retention.runTtl }),
  sweepBudgetPerTick: retention.sweepBudgetPerTick,
  ...(retention.executionStream === undefined
    ? {}
    : { executionStreamRetention: retention.executionStream }),
  maxStreamEventsPerTree: retention.maxStreamEventsPerTree,
  experimentRetention: retention.experiments,
});
