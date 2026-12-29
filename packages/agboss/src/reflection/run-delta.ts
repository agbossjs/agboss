import { notComparedCodeOf } from "../experiments/shadow-run.js";
import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import { NO_METRICS } from "../infrastructure/reflection-rollup-merge.js";
import type {
  LatencyBuckets,
  ReflectionAnomalySample,
  ReflectionBucketMetrics,
  ReflectionRollupDelta,
} from "../infrastructure/reflection-rollup-types.js";
import { hours } from "../units/index.js";
import { anomalyOf } from "./anomaly-sample.js";
import { bucketKeyOf } from "./bucket-key.js";
import { latencyBucketsOf } from "./histogram.js";
import { nameOf } from "./names.js";
import { isCode, MAX_VISITS_CODE, nodesOf, TOOL_SPIN_CODE } from "./node-metrics.js";
import type { EndedRunFacts, ReflectionSettings } from "./run-facts.js";
import { blocksOf, isRunJudgedOk } from "./verdicts.js";

/** How long a repeat of a run's delta adds nothing (the store's own row of it): longer than any repeat waits. */
export const COUNTED_FOR = hours(48);

/** What an ended run adds to its hourly bucket, and the sample it leaves (#1664). */

/** A delta and the sample that goes with it, or the reason the recorder refuses the run. */
export type RunRollup =
  | {
      readonly delta: ReflectionRollupDelta;
      readonly anomaly?: ReflectionAnomalySample | undefined;
    }
  | { readonly refused: string };

const ENDED_COUNTER: Readonly<
  Partial<Record<ExecutionHistoryStatus, "succeededRuns" | "failedRuns" | "cancelledRuns">>
> = {
  [ExecutionHistoryStatus.Finished]: "succeededRuns",
  [ExecutionHistoryStatus.Failed]: "failedRuns",
  [ExecutionHistoryStatus.Cancelled]: "cancelledRuns",
  [ExecutionHistoryStatus.Stopped]: "cancelledRuns",
};

const micros = (usd: number): number => Math.round(usd * 1_000_000);

/** The names of the run's errors, counted: the steps' and the run's own, unless its last step is the one that ended it. */
function errorCodesOf(facts: EndedRunFacts): Record<string, number> | undefined {
  const codes = new Map<string, number>();
  const failed = facts.steps.map((step) => step.error);
  // the visit that ended the run failed with the run's own error: one failure, one count
  const isOwnCounted = failed.at(-1)?.code === facts.error?.code;
  for (const error of isOwnCounted ? failed : [...failed, facts.error]) {
    if (error === undefined) continue;
    const code = nameOf(error.code);
    if (code === undefined) return undefined;
    codes.set(code, (codes.get(code) ?? 0) + 1);
  }
  return Object.fromEntries(codes);
}

const oneIf = (is: boolean): number => (is ? 1 : 0);

/** Whether the run spun, ran a cycle to its limit, or had something blocked, each counted once. */
function limitsHitBy(
  facts: EndedRunFacts,
): Pick<ReflectionBucketMetrics, "toolSpinRuns" | "cycleSaturatedRuns" | "guardrailBlockedRuns"> {
  const errors = [...facts.steps.map((step) => step.error), facts.error];
  return {
    toolSpinRuns: oneIf(errors.some((error) => isCode(error, TOOL_SPIN_CODE))),
    cycleSaturatedRuns: oneIf(errors.some((error) => isCode(error, MAX_VISITS_CODE))),
    guardrailBlockedRuns: oneIf(facts.steps.some((step) => blocksOf(step).length > 0)),
  };
}

/** Whether the run's judges passed it or failed it; neither when none gave a verdict. */
function judgingOf(
  facts: EndedRunFacts,
): Pick<ReflectionBucketMetrics, "judgePassedRuns" | "judgeFailedRuns"> {
  const isOk = isRunJudgedOk(facts.steps);
  return { judgePassedRuns: oneIf(isOk === true), judgeFailedRuns: oneIf(isOk === false) };
}

/** A histogram with the one time, empty for a time nobody knows. */
const observedOf = (ms: number | undefined): LatencyBuckets =>
  ms === undefined ? NO_METRICS.durationBuckets : latencyBucketsOf(ms);

/** The counters of the run: its status, tokens, spend, histograms, nodes and error codes, or why it is refused. */
function metricsOf(facts: EndedRunFacts): ReflectionBucketMetrics | { readonly refused: string } {
  if (facts.notCompared !== undefined)
    return { ...NO_METRICS, errorCodeCounts: { [notComparedCodeOf(facts.notCompared)]: 1 } };
  if (facts.status === ExecutionHistoryStatus.Paused) return { ...NO_METRICS, heldRuns: 1 };
  const nodes = nodesOf(facts.steps, facts.pauses);
  if ("refused" in nodes) return nodes;
  const errorCodeCounts = errorCodesOf(facts);
  if (errorCodeCounts === undefined)
    return { refused: "an error code is a name no rollup may key by" };
  const counter = ENDED_COUNTER[facts.status];
  return {
    ...NO_METRICS,
    totalRuns: 1,
    // a run that asked pauses is counted in the hours it asked them
    pauseCohortRuns: oneIf((facts.pauseMoments ?? []).length === 0),
    ...(counter === undefined ? {} : { [counter]: 1 }),
    ...limitsHitBy(facts),
    ...judgingOf(facts),
    totalInputTokens: facts.spend.inputTokens,
    totalCachedInputTokens: facts.spend.cacheReadTokens,
    totalOutputTokens: facts.spend.outputTokens,
    totalSpendMicros: micros(facts.spend.totalUsd),
    durationBuckets: observedOf(facts.durationMs),
    queueWaitBuckets: observedOf(facts.queueWaitMs),
    nodes: nodes.nodes,
    errorCodeCounts,
  };
}

/** The delta (and sample) of a run, or the reason it is refused: a name no store may key by. */
export function runRollupOf(facts: EndedRunFacts, settings: ReflectionSettings): RunRollup {
  const key = bucketKeyOf(facts, facts.endedAt, settings);
  if ("refused" in key) return key;
  const metrics = metricsOf(facts);
  if ("refused" in metrics) return metrics;
  return {
    delta: {
      ...key,
      rootExecutionId: facts.executionId,
      runPhase: facts.status === ExecutionHistoryStatus.Paused ? "held" : "ended",
      countedUntil: new Date(facts.endedAt.getTime() + COUNTED_FOR),
      metrics,
      expiresAt: new Date(facts.endedAt.getTime() + settings.rollupTtlMs),
      anomalyReservoirPerBucket: settings.anomalyReservoirPerBucket,
    },
    anomaly:
      facts.status === ExecutionHistoryStatus.Paused || facts.notCompared !== undefined
        ? undefined
        : anomalyOf(facts, settings, metrics.totalSpendMicros),
  };
}
