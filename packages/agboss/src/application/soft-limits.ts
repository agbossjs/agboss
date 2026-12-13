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
  const factor = limits.exceedP99Factor ?? Number.POSITIVE_INFINITY;
  const known = baseline !== undefined && baseline.sampleCount >= MIN_SAMPLES.p99;
  return figures.flatMap((one) => {
    const found: SoftLimitBreach[] = [];
    if (one.observed > (one.ceiling ?? Number.POSITIVE_INFINITY))
      found.push({
        dimension: one.dimension,
        basis: SoftLimitBasis.Static,
        observed: one.observed,
        threshold: one.ceiling ?? 0,
      });
    // a p99 that is unknown (too few samples) or zero holds no one: no alarm from a guess or a free start
    const p99 = known ? (one.p99 ?? 0) : 0;
    if (p99 > 0 && one.observed > p99 * factor)
      found.push({
        dimension: one.dimension,
        basis: SoftLimitBasis.P99,
        observed: one.observed,
        threshold: p99 * factor,
      });
    return found;
  });
}
