import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import { NO_METRICS } from "../infrastructure/reflection-rollup-merge.js";
import type {
  NodeRollupMetrics,
  ReflectionAnomalySample,
  ReflectionBucketMetrics,
  ReflectionRollupDelta,
} from "../infrastructure/reflection-rollup-types.js";
import { anomalyOf } from "./anomaly-sample.js";
import { bucketKeyOf } from "./bucket-key.js";
import { latencyBucketsOf } from "./histogram.js";
import { nameOf } from "./names.js";
import { isCode, MAX_VISITS_CODE, nodesOf, TOOL_SPIN_CODE } from "./node-metrics.js";
import type { EndedRunFacts, ReflectionSettings } from "./run-facts.js";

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

/** The names of the run's errors: the steps' and the run's own, counted. */
function errorCodesOf(facts: EndedRunFacts): Record<string, number> | undefined {
  const codes = new Map<string, number>();
  const all = [...facts.steps.map((step) => step.error), facts.error];
  for (const error of all) {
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
  const decisions = facts.steps.flatMap((step) => step.guardrailDecisions);
  return {
    toolSpinRuns: oneIf(errors.some((error) => isCode(error, TOOL_SPIN_CODE))),
    cycleSaturatedRuns: oneIf(errors.some((error) => isCode(error, MAX_VISITS_CODE))),
    guardrailBlockedRuns: oneIf(decisions.some((decision) => decision.isBlocked)),
  };
}

/** Whether the run's judges passed it or failed it; neither when none looked. */
function judgingOf(
  facts: EndedRunFacts,
  nodes: Readonly<Record<string, NodeRollupMetrics>>,
): Pick<ReflectionBucketMetrics, "judgePassedRuns" | "judgeFailedRuns"> {
  const wasJudged = facts.steps.some((step) => step.judgeVerdicts.length > 0);
  const hasFailed = Object.values(nodes).some((node) => node.judgeFailures > 0);
  return {
    judgePassedRuns: oneIf(wasJudged && !hasFailed),
    judgeFailedRuns: oneIf(hasFailed),
  };
}

/** The counters of the run: its status, tokens, spend, histograms, nodes and error codes, or why it is refused. */
function metricsOf(facts: EndedRunFacts): ReflectionBucketMetrics | { readonly refused: string } {
  if (facts.status === ExecutionHistoryStatus.Paused) return { ...NO_METRICS, heldRuns: 1 };
  const nodes = nodesOf(facts.steps);
  if ("refused" in nodes) return nodes;
  const errorCodeCounts = errorCodesOf(facts);
  if (errorCodeCounts === undefined)
    return { refused: "an error code is a name no rollup may key by" };
  const counter = ENDED_COUNTER[facts.status];
  return {
    ...NO_METRICS,
    totalRuns: 1,
    ...(counter === undefined ? {} : { [counter]: 1 }),
    ...limitsHitBy(facts),
    ...judgingOf(facts, nodes.nodes),
    totalInputTokens: facts.spend.inputTokens,
    totalCachedInputTokens: facts.spend.cacheReadTokens,
    totalOutputTokens: facts.spend.outputTokens,
    totalSpendMicros: micros(facts.spend.totalUsd),
    durationBuckets: latencyBucketsOf(facts.durationMs),
    queueWaitBuckets: latencyBucketsOf(facts.queueWaitMs ?? 0),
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
      metrics,
      expiresAt: new Date(facts.endedAt.getTime() + settings.rollupTtlMs),
      anomalyReservoirPerBucket: settings.anomalyReservoirPerBucket,
    },
    anomaly:
      facts.status === ExecutionHistoryStatus.Paused
        ? undefined
        : anomalyOf(facts, settings, metrics.totalSpendMicros),
  };
}
