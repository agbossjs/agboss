import { days, hours, seconds, type Milliseconds } from "../units/index.js";
import type { ExperimentCriteria, ExperimentGuardrails } from "./types.js";

/** How long an experiment may run before it is `isStale` (#1665, ADR-0048). */
export const MAX_DURATION_DEFAULT = days(14);

/** How long a finished experiment and its pins are kept. */
export const TTL_DEFAULT = days(30);

/** The shadow runs of one experiment that may be queued and running at once. */
export const MAX_CONCURRENT_SHADOWS_DEFAULT = 4;

/** How long a queued shadow may wait for a worker, holding its slot, before it is dropped. */
export const SHADOW_QUEUE_TTL_DEFAULT = hours(1);

/** The error of an experiment: over every test and every look of the variants it began with together (`evaluateVariants`). */
export const FAMILY_ALPHA = 0.05;

/** An experiment's guardrails with the defaults filled in. */
export interface ResolvedGuardrails {
  readonly guardrailMinRuns: number;
  readonly maxHoldCount: number;
  readonly maxErrorRateDelta: number;
  readonly grossErrorRateDelta: number;
  readonly maxFailedRunRate: number;
  readonly maxSpinRateDelta: number;
  readonly maxGuardrailBlockDelta: number;
  readonly maxStalledPauseDelta: number;
  readonly maxP95ExecutionLatencyFactor: number;
  readonly targetBuildOfflineGrace: Milliseconds;
}

/** An experiment's promotion criteria with the defaults filled in. */
export interface ResolvedCriteria {
  readonly minRunsPerVariant: number;
  readonly minObservationWindow: Milliseconds;
  readonly maturityLag: Milliseconds;
  readonly objective: "pareto" | "quality" | "cost" | "latency";
  readonly nonInferiorityMargin: number;
  readonly maxCostIncreaseRatio: number;
}

/** What a variant's rates may exceed control's by, and the share of failures it is stopped at on its own. */
const rateLimitsOf = (
  guardrails: ExperimentGuardrails,
): Pick<
  ResolvedGuardrails,
  | "maxErrorRateDelta"
  | "grossErrorRateDelta"
  | "maxFailedRunRate"
  | "maxSpinRateDelta"
  | "maxGuardrailBlockDelta"
  | "maxStalledPauseDelta"
> => ({
  maxErrorRateDelta: guardrails.maxErrorRateDelta ?? 0.05,
  grossErrorRateDelta: guardrails.grossErrorRateDelta ?? 0.25,
  maxFailedRunRate: guardrails.maxFailedRunRate ?? 0.5,
  maxSpinRateDelta: guardrails.maxSpinRateDelta ?? 0.05,
  maxGuardrailBlockDelta: guardrails.maxGuardrailBlockDelta ?? 0.1,
  maxStalledPauseDelta: guardrails.maxStalledPauseDelta ?? 0.1,
});

/** `guardrails` with what it leaves out at its default. */
export const guardrailsOf = (guardrails: ExperimentGuardrails): ResolvedGuardrails => ({
  ...rateLimitsOf(guardrails),
  guardrailMinRuns: guardrails.guardrailMinRuns ?? 20,
  maxHoldCount: guardrails.maxHoldCount ?? 0,
  maxP95ExecutionLatencyFactor: guardrails.maxP95ExecutionLatencyFactor ?? 2,
  targetBuildOfflineGrace: guardrails.targetBuildOfflineGrace ?? seconds(60),
});

/** `criteria` with what it leaves out at its default. */
export const criteriaOf = (criteria: ExperimentCriteria): ResolvedCriteria => ({
  minRunsPerVariant: criteria.minRunsPerVariant ?? 100,
  minObservationWindow: criteria.minObservationWindow ?? hours(24),
  maturityLag: criteria.maturityLag ?? hours(1),
  objective: criteria.objective ?? "pareto",
  nonInferiorityMargin: criteria.nonInferiorityMargin ?? 0.01,
  maxCostIncreaseRatio: criteria.maxCostIncreaseRatio ?? 0.1,
});
