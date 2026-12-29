import type { ReflectionScope } from "../infrastructure/reflection-rollup-types.js";
import type { EndedOfVariant } from "../infrastructure/root-queue-results.js";
import { inOrder, periodOf, type ObservedHour } from "./observation.js";
import type { ExperimentRecord } from "./record.js";
import { notComparedReasonOf } from "./shadow-run.js";
import { CONTROL, ExperimentMode } from "./types.js";

/** The counters of a reflection rollup bucket (#1664, `ReflectionRollupBucket`) an experiment is judged by. */
export type RollupHour = Omit<ObservedHour, "bucketWidthMs" | "endedRuns"> & {
  readonly bucketWidthMs: number;
};

/** What the reader needs of `ReflectionRollupRepository` (#1664). */
export interface RollupReader {
  queryBuckets(filter: {
    readonly experimentId?: string;
    readonly variantId?: string;
    readonly tenantId?: string | undefined;
    readonly workflow?: string;
    readonly sinceMs?: number;
    readonly scope: ReflectionScope;
  }): Promise<readonly RollupHour[]>;
}

/** What the reader needs of `RootExecutionQueueRepository`: the count of ended roots that does not come from a rollup. */
export interface EndedReader {
  endedOfExperiment(experimentId: string): Promise<readonly EndedOfVariant[]>;
}

/** The experiment an arm is of. */
export type ReadExperiment = Pick<
  ExperimentRecord,
  "experimentId" | "mode" | "workflow" | "tenantScope" | "createdAt"
>;

const summed = (left: ObservedHour, right: ObservedHour): ObservedHour => ({
  bucketStartMs: left.bucketStartMs,
  bucketWidthMs: left.bucketWidthMs,
  totalRuns: left.totalRuns + right.totalRuns,
  failedRuns: left.failedRuns + right.failedRuns,
  toolSpinRuns: left.toolSpinRuns + right.toolSpinRuns,
  guardrailBlockedRuns: left.guardrailBlockedRuns + right.guardrailBlockedRuns,
  stalledPauseRuns: left.stalledPauseRuns + right.stalledPauseRuns,
  pauseCohortRuns: left.pauseCohortRuns + right.pauseCohortRuns,
  pausesOpened: left.pausesOpened + right.pausesOpened,
  pausesClosed: left.pausesClosed + right.pausesClosed,
  totalSpendMicros: left.totalSpendMicros + right.totalSpendMicros,
  durationBuckets: left.durationBuckets.map(
    (count, at) => count + (right.durationBuckets[at] ?? 0),
  ),
});

/** An hour no rollup is of. */
const emptyHour = (bucketStartMs: number, bucketWidthMs: number): ObservedHour => ({
  ...{ bucketStartMs, bucketWidthMs, totalRuns: 0, failedRuns: 0, toolSpinRuns: 0 },
  ...{ guardrailBlockedRuns: 0, stalledPauseRuns: 0, pauseCohortRuns: 0 },
  ...{ pausesOpened: 0, pausesClosed: 0, totalSpendMicros: 0, durationBuckets: [] },
});

/** The buckets of one start and width added up, oldest first: two widths from one start are two periods. */
function byPeriod(buckets: readonly RollupHour[]): ObservedHour[] {
  const byStart = new Map<string, ObservedHour>();
  for (const hour of buckets) {
    const known = byStart.get(periodOf(hour));
    byStart.set(periodOf(hour), known === undefined ? hour : summed(known, hour));
  }
  return [...byStart.values()].sort(inOrder);
}

/** The buckets of an arm: what its live runs counted, a shadow variant's its shadows', a mirror's control every live run it draws from. */
function bucketsOf(
  rollups: RollupReader,
  record: ReadExperiment,
  arm: string,
): Promise<readonly RollupHour[]> {
  const { experimentId, mode, workflow, tenantScope, createdAt } = record;
  if (mode !== ExperimentMode.ShadowMirror)
    return rollups.queryBuckets({ experimentId, variantId: arm, scope: "include-canaries" });
  if (arm !== CONTROL)
    return rollups.queryBuckets({ experimentId, variantId: arm, scope: "shadow-only" });
  return rollups.queryBuckets({
    tenantId: tenantScope === "*" ? undefined : tenantScope,
    ...{ workflow, sinceMs: createdAt.getTime(), scope: "include-canaries" },
  });
}

type EndedHour = ObservedHour & { readonly endedRuns: number };

const endOf = ({ bucketStartMs, bucketWidthMs = 0 }: ObservedHour): number =>
  bucketStartMs + bucketWidthMs;

/**
 * `hours` with the ended roots of the periods of the width `widthMs` that such a period has no run of moved to a period of another width
 * it shares time with, as many as that one counted: around a change of the width both count, each root once.
 */
function sharedOut(hours: Map<string, EndedHour>, widthMs: number): void {
  for (const [otherKey, other] of hours) {
    if (other.bucketWidthMs === widthMs) continue;
    let missing = other.totalRuns;
    for (const [key, own] of hours) {
      if (own.bucketWidthMs !== widthMs) continue;
      if (own.bucketStartMs >= endOf(other) || endOf(own) <= other.bucketStartMs) continue;
      const moved = Math.min(missing, Math.max(0, own.endedRuns - own.totalRuns));
      missing -= moved;
      hours.set(key, { ...own, endedRuns: own.endedRuns - moved });
    }
    hours.set(otherKey, { ...other, endedRuns: other.totalRuns - missing });
  }
}

/** `observed` with the count of ended roots beside each hour's; an hour that has roots and no rollup is there with none counted. */
function withEnded(
  observed: readonly ObservedHour[],
  ended: readonly EndedOfVariant[],
  widthMs: number,
): ObservedHour[] {
  const hours = new Map<string, EndedHour>(
    observed.map((hour) => [periodOf(hour), { ...hour, endedRuns: 0 }]),
  );
  for (const { hourStartMs, ended: count } of ended) {
    const start = Math.floor(hourStartMs / widthMs) * widthMs;
    const none = { ...emptyHour(start, widthMs), endedRuns: 0 };
    const hour = hours.get(periodOf(none)) ?? none;
    hours.set(periodOf(none), { ...hour, endedRuns: hour.endedRuns + count });
  }
  sharedOut(hours, widthMs);
  return [...hours.values()].sort(inOrder);
}

/**
 * `readHours` of the monitor over the reflection rollups (#1664): one arm — `"control"` or a variant — over every tenant, build and
 * profile, a period each, oldest first, with how many of its roots the queue saw end (`endedOfExperiment`): rollups that are late or
 * lost are told by it. `widthMs` is the width of the application's buckets. A mirror's arms have no such count: a shadow is never
 * promoted, and its control is the workflow's live traffic, no row of the experiment's.
 */
export const hoursOfRollups =
  (parts: {
    readonly rollups: RollupReader;
    readonly rootQueue: EndedReader;
    readonly widthMs: number;
  }) =>
  async (record: ReadExperiment, arm: string): Promise<readonly ObservedHour[]> => {
    const observed = byPeriod(await bucketsOf(parts.rollups, record, arm));
    if (record.mode === ExperimentMode.ShadowMirror) return observed;
    const ended = await parts.rootQueue.endedOfExperiment(record.experimentId);
    const own = ended.filter((one) => one.variantId === arm);
    return withEnded(observed, own, parts.widthMs);
  };

/** Shadows of a variant that say nothing of it (#1665): how many ended for one reason. */
export interface NotComparedShadows {
  readonly variantId: string;
  /**
   * `rate_limit`, `circuit_open`: given up for live traffic; `refused`: reached what a dry run cannot answer (declare the service's
   * effect); `spend_cap`: the variant's shadows spent their `maxSpendUsd`; `stopped`: not wanted any more; `stale`: waited too long.
   */
  readonly reason: string;
  readonly shadows: number;
}

/** What the reader of the shadows nobody compares needs of `ReflectionRollupRepository` (#1664). */
export interface NotComparedReader {
  queryBuckets(filter: { readonly experimentId: string; readonly scope: "shadow-only" }): Promise<
    readonly {
      readonly variantId: string;
      readonly errorCodeCounts: Readonly<Record<string, number>>;
    }[]
  >;
}

/** The shadows of an experiment that were not compared, by variant and reason, as long as the rollups keep them. */
export async function notComparedShadowsOf(
  rollups: NotComparedReader,
  experimentId: string,
): Promise<readonly NotComparedShadows[]> {
  const found = new Map<string, NotComparedShadows>();
  for (const bucket of await rollups.queryBuckets({ experimentId, scope: "shadow-only" }))
    for (const [code, count] of Object.entries(bucket.errorCodeCounts)) {
      const reason = notComparedReasonOf(code);
      if (reason === undefined) continue;
      const { variantId } = bucket;
      const key = JSON.stringify([variantId, reason]);
      const shadows = (found.get(key)?.shadows ?? 0) + count;
      found.set(key, { variantId, reason, shadows });
    }
  return [...found].sort(([left], [right]) => (left < right ? -1 : 1)).map(([, one]) => one);
}
