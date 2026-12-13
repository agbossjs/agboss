import type { Milliseconds, Usd } from "../units/index.js";
import type { ExecutionTreeSummary } from "../infrastructure/execution-history-types.js";
import { MIN_SAMPLES } from "../eval/percentile.js";
import type { PercentileTriplet } from "../eval/percentile.js";

/**
 * Soft tail limits (#1550): `@Workflow({ softLimits })` and `@Application({ defaults: { softLimits } })`.
 * A finished execution is compared with the rolling p99 of its start times a factor, and with fixed
 * ceilings; a breach marks, logs and counts — it never fails, stops or slows a run, and it never
 * touches a hard bound (`maxSteps`, a timeout, `maxTokens`, a `@Budget`).
 */
export interface SoftLimitOptions {
  /** A finished execution above `p99 × factor` of its start's rolling window is an outlier (needs 100 samples); a factor above 1. */
  readonly exceedP99Factor?: number;
  /** A finished execution whose active time (its human waits left out) is above this is an outlier. */
  readonly maxExpectedDuration?: Milliseconds;
  /** A finished execution that billed more output tokens than this is an outlier. */
  readonly maxExpectedOutputTokens?: number;
  /** A finished execution that spent more than this is an outlier. */
  readonly maxExpectedUsd?: Usd;
  /** Whether an outlier is marked `soft-limit.p99-exceeded` so a payload compaction keeps its whole trace (#865); default `true`. */
  readonly markAnomaly?: boolean;
}

/** The anomaly code an outlier is marked with. */
export const SOFT_LIMIT_ANOMALY_CODE = "soft-limit.p99-exceeded";

/** What was exceeded. */
export enum SoftLimitDimension {
  Duration = "duration",
  OutputTokens = "output-tokens",
  Usd = "usd",
}

/** What a threshold is made of: a rolling p99 times a factor, or a fixed ceiling. */
export enum SoftLimitBasis {
  P99 = "p99",
  Static = "static",
}

/** One breach: which figure, what it was, what it was held to. */
export interface SoftLimitBreach {
  readonly dimension: SoftLimitDimension;
  readonly basis: SoftLimitBasis;
  readonly observed: number;
  readonly threshold: number;
}

/** The soft limits of a workflow: its own fields over the application's default. */
export function softLimitsOver(
  inherited: SoftLimitOptions | undefined,
  own: SoftLimitOptions | undefined,
): SoftLimitOptions | undefined {
  return inherited === undefined && own === undefined ? undefined : { ...inherited, ...own };
}

/** A finite number above `floor` (or at it, when `isClosed`), else the text of why not. */
const isPositiveFinite = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * The problems of a declared `softLimits` (`[soft-limits.invalid-threshold]`): a factor that is not a
 * finite number above 1, a ceiling that is not a finite number above 0, a `markAnomaly` that is not a
 * boolean, or limits that set nothing.
 */
export function softLimitProblemsOf(limits: SoftLimitOptions): readonly string[] {
  const problems: string[] = [];
  const { exceedP99Factor } = limits;
  if (
    exceedP99Factor !== undefined &&
    !(typeof exceedP99Factor === "number" && Number.isFinite(exceedP99Factor) && exceedP99Factor > 1)
  )
    problems.push(`exceedP99Factor must be a number above 1, got ${String(exceedP99Factor)}`);
  for (const key of ["maxExpectedDuration", "maxExpectedOutputTokens", "maxExpectedUsd"] as const) {
    const value = limits[key];
    if (value !== undefined && !isPositiveFinite(value))
      problems.push(`${key} must be a number above 0, got ${String(value)}`);
  }
  if (limits.markAnomaly !== undefined && typeof limits.markAnomaly !== "boolean")
    problems.push(`markAnomaly must be true or false, got ${String(limits.markAnomaly)}`);
  const sets = [
    limits.exceedP99Factor,
    limits.maxExpectedDuration,
    limits.maxExpectedOutputTokens,
    limits.maxExpectedUsd,
  ].some((value) => value !== undefined);
  if (!sets && problems.length === 0)
    problems.push(
      "it sets no threshold: give exceedP99Factor, maxExpectedDuration, maxExpectedOutputTokens or maxExpectedUsd",
    );
  return problems;
}

/** The rolling distribution of the window the run is compared with: the three figures' triplets. */
export interface RollingBaseline {
  readonly sampleCount: number;
  readonly activeDurationMs: PercentileTriplet;
  readonly outputTokens: PercentileTriplet;
  readonly spendUsd: PercentileTriplet;
}

/**
 * The breaches of a finished run's summary: against the fixed ceilings, and — when the baseline has
 * 100 samples, so its p99 is known — against `p99 × exceedP99Factor` (a p99 below that is never
 * guessed at, so no false alarm). The baseline is the window before this run.
 */
export function softLimitBreachesOf(
  summary: ExecutionTreeSummary,
  limits: SoftLimitOptions,
  baseline: RollingBaseline | undefined,
): readonly SoftLimitBreach[] {
  const figures = [
    {
      dimension: SoftLimitDimension.Duration,
      observed: summary.activeDurationMs,
      ceiling: limits.maxExpectedDuration,
      p99: baseline?.activeDurationMs.p99 ?? null,
    },
    {
      dimension: SoftLimitDimension.OutputTokens,
      observed: summary.outputTokens,
      ceiling: limits.maxExpectedOutputTokens,
      p99: baseline?.outputTokens.p99 ?? null,
    },
    {
      dimension: SoftLimitDimension.Usd,
      observed: summary.totalUsd,
      ceiling: limits.maxExpectedUsd,
      p99: baseline?.spendUsd.p99 ?? null,
    },
  ];
  const factor = limits.exceedP99Factor;
  const known = baseline !== undefined && baseline.sampleCount >= MIN_SAMPLES.p99;
  return figures.flatMap((one) => {
    const found: SoftLimitBreach[] = [];
    if (one.ceiling !== undefined && one.observed > one.ceiling)
      found.push({
        dimension: one.dimension,
        basis: SoftLimitBasis.Static,
        observed: one.observed,
        threshold: one.ceiling,
      });
    if (factor !== undefined && known && one.p99 !== null && one.p99 > 0) {
      const threshold = one.p99 * factor;
      if (one.observed > threshold)
        found.push({
          dimension: one.dimension,
          basis: SoftLimitBasis.P99,
          observed: one.observed,
          threshold,
        });
    }
    return found;
  });
}
