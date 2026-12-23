import type { ResolvedGuardrails } from "./defaults.js";
import { countsOf, p95DurationMs, strataOf, type ObservedHour } from "./observation.js";
import { stratifiedDifference } from "./statistics.js";

/** Why a variant is rolled back or held from promotion. */
export type VerdictCode =
  | "holds"
  | "spend"
  | "error"
  | "spin"
  | "guardrail_block"
  | "stalled_pause"
  | "execution_p95"
  | "worse"
  | "collecting-runs"
  | "collecting-window"
  | "not-non-inferior"
  | "cost"
  | "latency";

export interface VerdictReason {
  readonly code: VerdictCode;
  readonly message: string;
}

/** One variant as the evaluator reads it. */
export interface VariantObservation {
  readonly hours: readonly ObservedHour[];
  /** The variant's own spend cap (USD); the lower of it and the experiment's holds. */
  readonly maxSpendUsd?: number | undefined;
}

const sum = (hours: readonly ObservedHour[], count: (hour: ObservedHour) => number): number =>
  hours.reduce((total, hour) => total + count(hour), 0);

const reason = (code: VerdictCode, message: string): VerdictReason => ({ code, message });

/** The rate guardrails: each counter's stratified difference against control, over its limit. */
const RATE_GUARDS = [
  ["error", countsOf.failed, "maxErrorRateDelta"],
  ["spin", countsOf.spin, "maxSpinRateDelta"],
  ["guardrail_block", countsOf.guardrailBlocked, "maxGuardrailBlockDelta"],
  ["stalled_pause", countsOf.stalledPause, "maxStalledPauseDelta"],
] as const;

/**
 * The guardrails `variant` crosses (#1665, AC4): held runs and spend at once, whatever the runs; the rates and the p95 of the
 * pure execution time only once the variant has `guardrailMinRuns` runs. The queue wait — a cold start's — is never read.
 */
export function breachesOf(
  control: readonly ObservedHour[],
  variant: VariantObservation,
  guardrails: ResolvedGuardrails,
): VerdictReason[] {
  const found: VerdictReason[] = [];
  const held = sum(variant.hours, (hour) => hour.heldRuns);
  if (held > guardrails.maxHoldCount)
    found.push(
      reason(
        "holds",
        `${String(held)} runs were held, at most ${String(guardrails.maxHoldCount)} allowed`,
      ),
    );
  const caps = [variant.maxSpendUsd, guardrails.maxSpendUsdPerVariant].filter(
    (cap) => cap !== undefined,
  );
  const spent = sum(variant.hours, (hour) => hour.totalSpendMicros) / 1_000_000;
  if (caps.length > 0 && spent > Math.min(...caps))
    found.push(
      reason(
        "spend",
        `${String(spent)} USD spent, over the cap of ${String(Math.min(...caps))} USD`,
      ),
    );
  if (sum(variant.hours, (hour) => hour.totalRuns) < guardrails.guardrailMinRuns) return found;
  for (const [code, count, limit] of RATE_GUARDS) {
    const { difference } = stratifiedDifference(strataOf(control, variant.hours, count));
    if (difference > guardrails[limit])
      found.push(
        reason(
          code,
          `${code} rate is ${String(difference)} above control's, over ${String(guardrails[limit])}`,
        ),
      );
  }
  const controlP95 = p95DurationMs(control);
  const variantP95 = p95DurationMs(variant.hours);
  if (controlP95 > 0 && variantP95 / controlP95 > guardrails.maxP95ExecutionLatencyFactor)
    found.push(
      reason(
        "execution_p95",
        `execution p95 is ${String(variantP95)} ms against control's ${String(controlP95)} ms`,
      ),
    );
  return found;
}
