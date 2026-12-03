import type { EvalRunResult } from "./report.js";
import type { EvalExecutionTrace, EvalStepTrace, EvalTrajectory } from "./trace.js";

/**
 * What a case cost and how it went, per executed run (#864): the numbers a baseline keeps and a Pareto
 * budget reads. `usd` and `tokens` are the candidate's own executions (a judge's calls are the yardstick, not
 * the candidate); `latencyMs` is the time its steps took; `retryRate` the share of its runs in which an
 * answer or the arguments of a tool failed validation and had to be asked again.
 */
export interface EvalCaseMetrics {
  readonly usd: number;
  readonly tokens: number;
  /** None when no run kept a trace to measure. */
  readonly latencyMs?: number;
  readonly retryRate: number;
}

const stepMs = (step: EvalStepTrace): number =>
  new Date(step.endedAt).getTime() - new Date(step.startedAt).getTime();

const trajectoriesOf = (trace: EvalTrajectory): readonly EvalTrajectory[] => [
  trace,
  ...trace.children.flatMap(trajectoriesOf),
];

/** The time a run's steps took, own and children's; none for a run without a trace. */
export function latencyOf(trace: EvalExecutionTrace | undefined): number | undefined {
  if (trace === undefined) return undefined;
  const total = trajectoriesOf(trace)
    .flatMap((one) => one.steps)
    .reduce((sum, step) => sum + Math.max(0, stepMs(step)), 0);
  return Number.isFinite(total) ? total : undefined;
}

/** Whether a run had to ask again: a step's answer, or the arguments of a tool call, failed validation. */
export function isRetried(trace: EvalExecutionTrace | undefined): boolean {
  if (trace === undefined) return false;
  return trajectoriesOf(trace)
    .flatMap((one) => one.steps)
    .some(
      (step) =>
        step.validationAttempts > 0 || step.toolCalls.some((call) => call.validationAttempts > 0),
    );
}

const meanOf = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

/** The metrics of a case over its executed runs; none for a case that ran none. */
export function caseMetricsOf(results: readonly EvalRunResult[]): EvalCaseMetrics | undefined {
  if (results.length === 0) return undefined;
  const latencies = results.flatMap((one) => latencyOf(one.trace) ?? []);
  return {
    usd: meanOf(results.map((one) => one.executionUsd)),
    tokens: meanOf(results.map((one) => one.executionTokens ?? 0)),
    ...(latencies.length === 0 ? {} : { latencyMs: meanOf(latencies) }),
    retryRate: meanOf(results.map((one) => (isRetried(one.trace) ? 1 : 0))),
  };
}
