import { hours, type Milliseconds } from "../units/index.js";
import type { Stratum } from "./statistics.js";

/**
 * What the evaluator reads of an arm (#1665): its runs by hour, as the reflection rollups (#1664) count them — the same
 * field names, so a rollup bucket is an `ObservedHour` as it is. A caller merges the buckets of one arm that share an hour
 * (builds and profiles of one variant) before it hands them over.
 */
export interface ObservedHour {
  readonly bucketStartMs: number;
  /** How long the bucket is; default one hour. */
  readonly bucketWidthMs?: number | undefined;
  readonly totalRuns: number;
  /** How many of the arm's roots ended in the hour by the root queue, which counts them apart; absent = nobody counted. */
  readonly endedRuns?: number | undefined;
  readonly failedRuns: number;
  readonly toolSpinRuns: number;
  readonly guardrailBlockedRuns: number;
  /** The runs with a pause of the hour that waited too long, each run once, whenever that was found. */
  readonly stalledPauseRuns: number;
  /** The runs a stalled one of the hour is one of: those that asked a pause in it, and those that ended in it and never asked one. */
  readonly pauseCohortRuns: number;
  /** Pauses that opened in the hour, and the ones that closed in it, whenever they opened. */
  readonly pausesOpened: number;
  readonly pausesClosed: number;
  readonly totalSpendMicros: number;
  /** Pure execution time (`endedAt − claimedAt`) in the bins of `LATENCY_BOUNDS_MS`; the queue wait, a cold start's, is never read. */
  readonly durationBuckets: readonly number[];
}

const HOUR = hours(1);

/** The sum of a counter over `observed`. */
export const totalOf = (
  observed: readonly ObservedHour[],
  count: (hour: ObservedHour) => number,
): number => observed.reduce((sum, hour) => sum + count(hour), 0);

/** What names a period: two of different widths from one start, of before and after a change of the bucket width, are two. */
export const periodOf = ({ bucketStartMs, bucketWidthMs = HOUR }: ObservedHour): string =>
  `${String(bucketStartMs)}/${String(bucketWidthMs)}`;

/** Oldest first; of two from one start the shorter one first. */
export const inOrder = (left: ObservedHour, right: ObservedHour): number =>
  left.bucketStartMs - right.bucketStartMs ||
  (left.bucketWidthMs ?? HOUR) - (right.bucketWidthMs ?? HOUR);

/**
 * The hours of a variant, oldest first, paired with control's for one counter; an hour control did not run in has no runs of its.
 * `runs` counts the runs the counted ones are of.
 */
export function strataOf(
  control: readonly ObservedHour[],
  variant: readonly ObservedHour[],
  count: (hour: ObservedHour) => number,
  runs: (hour: ObservedHour) => number = countsOf.runs,
): Stratum[] {
  const controlByHour = new Map(control.map((hour) => [periodOf(hour), hour]));
  return variant.map((hour) => {
    const other = controlByHour.get(periodOf(hour));
    return {
      controlRuns: other === undefined ? 0 : runs(other),
      controlEvents: other === undefined ? 0 : count(other),
      variantRuns: runs(hour),
      variantEvents: count(hour),
    };
  });
}

/** The runs of an hour that ended and whose rollup never came: how they went is unknown. */
export const missingRunsOf = ({ endedRuns = 0, totalRuns }: ObservedHour): number =>
  Math.max(0, endedRuns - totalRuns);

/** `observed` with its missing runs in it, each of them failed, or none. */
const filled = (observed: readonly ObservedHour[], hasFailed: boolean): ObservedHour[] =>
  observed.map((hour) => ({
    ...hour,
    totalRuns: hour.totalRuns + missingRunsOf(hour),
    failedRuns: hour.failedRuns + (hasFailed ? missingRunsOf(hour) : 0),
  }));

/**
 * The arms as bad for the variant as the runs nobody knows can make them: every missing run of its own failed, every one of control's
 * went well. What is shown on these is true whatever the missing runs were.
 */
export const worstCaseOf = ({ control, variant }: Arms): Arms => ({
  control: filled(control, false),
  variant: filled(variant, true),
});

/** When an hour is read. */
export interface Maturity {
  readonly nowMs: number;
  /** How long after its end an hour waits while pauses are open at its end. */
  readonly lag: Milliseconds;
  /** How long after its end an hour may still get a run: what a crashed instance did not count is counted later. */
  readonly settling: Milliseconds;
}

/** The hours of an arm no comparison may read yet: the ones that are not over and settled, and the young ones a pause was open at the end of. */
function openHoursOf(
  observed: readonly ObservedHour[],
  { nowMs, lag, settling }: Maturity,
): number[] {
  let openPauses = 0;
  return [...observed]
    .sort(inOrder)
    .filter((hour) => {
      openPauses += hour.pausesOpened - hour.pausesClosed;
      const end = hour.bucketStartMs + (hour.bucketWidthMs ?? HOUR);
      return nowMs < end + settling || (nowMs < end + lag && openPauses > 0);
    })
    .map((hour) => hour.bucketStartMs);
}

/** Two arms, oldest hour first. */
export interface Arms {
  readonly control: readonly ObservedHour[];
  readonly variant: readonly ObservedHour[];
}

/**
 * The hours of both arms before the first one that is not final. A comparison reads the hours in one order that no later look
 * changes — the condition its error bound stands on — so an hour that waits holds back the ones after it, for the lag or the settling at most, whichever is longer.
 */
export function finalHoursOf(arms: Arms, maturity: Maturity): Arms {
  const until = Math.min(
    ...openHoursOf(arms.control, maturity),
    ...openHoursOf(arms.variant, maturity),
  );
  const before = (observed: readonly ObservedHour[]): ObservedHour[] =>
    observed.filter((hour) => hour.bucketStartMs < until).sort(inOrder);
  return { control: before(arms.control), variant: before(arms.variant) };
}

/** The hours of both arms that began at `sinceMs` or after it. */
export const hoursSince = (arms: Arms, sinceMs: number): Arms => {
  const since = (observed: readonly ObservedHour[]): ObservedHour[] =>
    observed.filter((hour) => hour.bucketStartMs >= sinceMs);
  return { control: since(arms.control), variant: since(arms.variant) };
};

export const countsOf = {
  runs: (hour: ObservedHour): number => hour.totalRuns,
  failed: (hour: ObservedHour): number => hour.failedRuns,
  spin: (hour: ObservedHour): number => hour.toolSpinRuns,
  guardrailBlocked: (hour: ObservedHour): number => hour.guardrailBlockedRuns,
  stalledPause: (hour: ObservedHour): number => hour.stalledPauseRuns,
  pauseCohort: (hour: ObservedHour): number => hour.pauseCohortRuns,
  spend: (hour: ObservedHour): number => hour.totalSpendMicros,
} as const;
