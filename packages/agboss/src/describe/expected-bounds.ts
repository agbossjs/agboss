import { byName } from "../core/order.js";
import { percentilesOf, type PercentileTriplet } from "../eval/percentile.js";
import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRecord,
  type ExecutionTreeSummary,
} from "../infrastructure/execution-history-types.js";
import { legacyTreeSummaryOf } from "../app/tree-summary.js";

/**
 * The expected cost and latency of a start beside its worst case (#1550): the p50, p95 and p99 of the
 * active duration, the wall duration, the output tokens and the spend of the `Finished` root executions
 * of one `(workflow, start)` — a distribution of what ran, advisory next to the hard bound of what may
 * run. A percentile below its minimum sample count is `null` ("unknown"), never extrapolated; the
 * samples of the execution history and of an eval are never one distribution.
 */

/** Where the samples came from: kept executions, or an eval's cases — never merged. */
export type ExpectationSource = "execution-history" | "eval";

export type { PercentileTriplet };

/** One ended root execution, as the percentiles read it. */
export interface ExpectationSample {
  readonly workflow: string;
  readonly start: string;
  /** Only a `Finished` one is in the percentiles; the rest are counted. */
  readonly status: ExecutionHistoryStatus;
  /** When it ended (ms since the epoch). */
  readonly endedAtMs: number;
  /** Its tenant: kept in memory to answer a per-tenant query, never exported. */
  readonly tenantId?: string | undefined;
  readonly summary: ExecutionTreeSummary;
}

/** The expected figures of one start (#1550). */
export interface StartExpectationStats {
  readonly workflow: string;
  readonly start: string;
  readonly source: ExpectationSource;
  readonly profile?: string;
  readonly snapshotHash?: string;
  readonly buildId?: string;
  /** `true` when the samples of more than one build are in it (`--build all`). */
  readonly mixedBuilds: boolean;
  readonly window?: { readonly from: string; readonly to: string };
  /** How many `Finished` executions the percentiles are read from. */
  readonly sampleCount: number;
  /** The executions in the window that did not finish (failed, stopped, cancelled): counted, never in a percentile. */
  readonly nonFinishedCount: number;
  readonly activeDurationMs: PercentileTriplet;
  readonly wallDurationMs: PercentileTriplet;
  readonly outputTokens: PercentileTriplet;
  readonly spendUsd: PercentileTriplet;
}

/** Which samples a read takes. */
export interface ExpectationQuery {
  /** Only this tenant's executions; every tenant's when absent. */
  readonly tenantId?: string | undefined;
  /** The width of the window back from `now`; default 7 days. */
  readonly windowMs?: number | undefined;
  /** At most this many `Finished` samples per start, the latest; default 1000. */
  readonly maxSamples?: number | undefined;
  /** `current`: the running assembly's snapshot (default); a build id; `all`: every build, `mixedBuilds` set. */
  readonly build?: "current" | "all" | (string & {}) | undefined;
  /** Only the executions that ran under this profile. */
  readonly profile?: string;
}

/** The default window of a read: 7 days. */
export const DEFAULT_EXPECTATION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** The most `Finished` samples per start a read takes, and the reservoir keeps. */
export const DEFAULT_EXPECTATION_MAX_SAMPLES = 1000;

/** What the reader says of itself: the build that is current, and now. */
export interface ExpectationContext {
  readonly source: ExpectationSource;
  readonly nowMs: number;
  readonly snapshotHash?: string | undefined;
}

const tripletOf = (values: readonly number[]): PercentileTriplet => {
  const { p50, p95, p99 } = percentilesOf(values);
  return { p50, p95, p99 };
};

/** The sample of a kept record: its summary, or one derived from its spend and times (a record from before #1550). */
export function sampleOfRecord(record: ExecutionHistoryRecord): ExpectationSample | undefined {
  // a fork ran only a part of its path (#1621): its figures say nothing of a whole run
  if (record.replayOf !== undefined) return undefined;
  // Stryker disable next-line StringLiteral: equivalent: any text that does not read as a time gives the same no sample
  const endedAtMs = Date.parse(record.endedAt ?? "");
  const summary = record.treeSummary ?? legacyTreeSummaryOf(record);
  if (Number.isNaN(endedAtMs) || summary === undefined) return undefined;
  if (!isEndedStatus(record.status)) return undefined;
  return {
    workflow: record.workflow.name,
    start: record.start.name,
    status: record.status,
    endedAtMs,
    tenantId: record.tenantId,
    summary,
  };
}

/** Whether a status is one of an execution that ended: a root that runs or rests has no figures yet. */
const isEndedStatus = (status: ExecutionHistoryStatus): boolean =>
  status !== ExecutionHistoryStatus.Running && status !== ExecutionHistoryStatus.Paused;

const finishedOf = (sample: ExpectationSample): boolean =>
  sample.status === ExecutionHistoryStatus.Finished;

/** The partition a sample is read in: build and profile by default, the profile only under `build: all`. */
function groupKeyOf(sample: ExpectationSample, isAll: boolean): string {
  const { summary } = sample;
  return JSON.stringify([
    sample.workflow,
    sample.start,
    summary.profile ?? null,
    isAll ? null : (summary.snapshotHash ?? null),
  ]);
}

function inBuild(sample: ExpectationSample, query: ExpectationQuery, ctx: ExpectationContext) {
  const build = query.build ?? "current";
  if (build === "all") return true;
  const { summary } = sample;
  return build === "current"
    ? ctx.snapshotHash === undefined || summary.snapshotHash === ctx.snapshotHash
    : summary.buildId === build;
}

/** Which build, snapshot and profile a group of samples is of: the one it holds, or `mixedBuilds` when it holds several. */
function identityOf(first: ExpectationSample, group: readonly ExpectationSample[]) {
  const builds = new Set(group.map((one) => one.summary.snapshotHash ?? one.summary.buildId));
  const { profile } = first.summary;
  const only = builds.size === 1 ? first.summary : undefined;
  return {
    ...(profile === undefined ? {} : { profile }),
    ...(only?.snapshotHash === undefined ? {} : { snapshotHash: only.snapshotHash }),
    ...(only?.buildId === undefined ? {} : { buildId: only.buildId }),
    mixedBuilds: builds.size > 1,
  };
}

/** Whether a sample is in the read: inside the window, of the tenant and the profile asked, of the build asked. */
function isWanted(
  sample: ExpectationSample,
  query: ExpectationQuery,
  ctx: ExpectationContext,
  fromMs: number,
): boolean {
  return (
    sample.endedAtMs >= fromMs &&
    sample.endedAtMs <= ctx.nowMs &&
    (query.tenantId === undefined || sample.tenantId === query.tenantId) &&
    (query.profile === undefined || sample.summary.profile === query.profile) &&
    inBuild(sample, query, ctx)
  );
}

/** `Finished` samples, the latest `maxSamples`; the others only counted (within the same window). */
function statsOf(
  first: ExpectationSample,
  group: readonly ExpectationSample[],
  parts: {
    readonly ctx: ExpectationContext;
    readonly query: ExpectationQuery;
    readonly fromMs: number;
  },
): StartExpectationStats {
  const { ctx, query, fromMs } = parts;
  const sorted = [...group].sort((a, b) => a.endedAtMs - b.endedAtMs);
  const finished = sorted
    .filter(finishedOf)
    .slice(-(query.maxSamples ?? DEFAULT_EXPECTATION_MAX_SAMPLES));
  const column = (pick: (summary: ExecutionTreeSummary) => number): PercentileTriplet =>
    tripletOf(finished.map((one) => pick(one.summary)));
  return {
    workflow: first.workflow,
    start: first.start,
    source: ctx.source,
    ...identityOf(first, group),
    window: { from: new Date(fromMs).toISOString(), to: new Date(ctx.nowMs).toISOString() },
    sampleCount: finished.length,
    nonFinishedCount: sorted.filter((one) => !finishedOf(one)).length,
    activeDurationMs: column((summary) => summary.activeDurationMs),
    wallDurationMs: column((summary) => summary.wallDurationMs),
    outputTokens: column((summary) => summary.outputTokens),
    spendUsd: column((summary) => summary.totalUsd),
  };
}

/**
 * The expected figures of every start the samples name (#1550): partitioned by `(workflow, start,
 * profile, snapshotHash)` — one partition per profile and, under `build: all`, one across builds —,
 * windowed, the latest `maxSamples` `Finished` samples of each; a failed or cancelled run counts in
 * `nonFinishedCount` and never deflates a percentile. Deterministic: the order is the workflows', then
 * the starts', then the profiles'.
 */
export function computeStartExpectations(
  samples: Iterable<ExpectationSample>,
  query: ExpectationQuery,
  ctx: ExpectationContext,
): readonly StartExpectationStats[] {
  const fromMs = ctx.nowMs - (query.windowMs ?? DEFAULT_EXPECTATION_WINDOW_MS);
  const isAll = query.build === "all";
  const groups = new Map<string, [ExpectationSample, ...ExpectationSample[]]>();
  for (const sample of samples) {
    if (!isWanted(sample, query, ctx, fromMs)) continue;
    const key = groupKeyOf(sample, isAll);
    const held = groups.get(key);
    if (held === undefined) groups.set(key, [sample]);
    else held.push(sample);
  }
  return [...groups.values()]
    .map((group) => statsOf(group[0], group, { ctx, query, fromMs }))
    .sort(
      (a, b) =>
        byName(a.workflow, b.workflow) ||
        byName(a.start, b.start) ||
        byName(a.profile ?? "", b.profile ?? ""),
    );
}

/** `unknown (n=9, need ≥10)` for a percentile that is not known, else the figure as `format` writes it. */
export function percentileText(
  value: number | null,
  parts: { readonly n: number; readonly need: number; readonly format: (value: number) => string },
): string {
  return value === null
    ? `unknown (n=${String(parts.n)}, need ≥${String(parts.need)})`
    : parts.format(value);
}
