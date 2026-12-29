import type { ResolvedGuardrails } from "./defaults.js";
import { evidenceOfRate } from "./evidence.js";
import { countsOf, totalOf, type ObservedHour } from "./observation.js";
import { reasonOf, type VerdictReason } from "./verdict.js";

/** One variant as the evaluator reads it. */
export interface VariantObservation {
  readonly hours: readonly ObservedHour[];
  /** How many of its executions the framework holds now (ADR-0040): no pause of a person's is one. `"unknown"`: they could not be read. */
  readonly heldRuns?: number | "unknown" | undefined;
  /** Since when it has its weight: only the hours from then on may promote it, all of them may roll it back. Default: all of them. */
  readonly weightedAtMs?: number | undefined;
}

/** What needs no comparison and no patience: executions held by the framework over `maxHoldCount` — counted, not estimated. */
export function countedReasons(
  { heldRuns = 0 }: VariantObservation,
  guardrails: ResolvedGuardrails,
): VerdictReason[] {
  return heldRuns === "unknown" || heldRuns <= guardrails.maxHoldCount
    ? []
    : [
        reasonOf(
          "holds",
          `${String(heldRuns)} executions are held, at most ${String(guardrails.maxHoldCount)} allowed`,
        ),
      ];
}

/** What keeps a variant whose holds nobody could read from a promotion: an unknown number passes no guardrail. */
export const unknownHolds = ({ heldRuns }: VariantObservation): VerdictReason[] =>
  heldRuns === "unknown"
    ? [
        reasonOf(
          "holds-unknown",
          "its held executions could not be read: it is not promoted on that",
        ),
      ]
    : [];

/**
 * A variant that fails on its own account: more than `maxFailedRunRate` of its runs, beyond chance. It asks nothing of control —
 * the stop that works when control has no data — and reads every hour, the one that runs now too.
 */
export function absoluteReasons(
  hours: readonly ObservedHour[],
  guardrails: ResolvedGuardrails,
  alpha: number,
): VerdictReason[] {
  const runs = totalOf(hours, countsOf.runs);
  const failed = totalOf(hours, countsOf.failed);
  if (runs < guardrails.guardrailMinRuns) return [];
  return evidenceOfRate(failed, runs, guardrails.maxFailedRunRate) < 1 / alpha
    ? []
    : [
        reasonOf(
          "absolute_failure",
          `${String(failed)} of ${String(runs)} runs failed: over ${String(100 * guardrails.maxFailedRunRate)} % beyond chance`,
        ),
      ];
}
