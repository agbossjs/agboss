import type { Histogram, Meter } from "@opentelemetry/api";
import { ExecutionHistoryStatus } from "../infrastructure/execution-history-types.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type {
  EndedFigures,
  ExpectationRecorderParts,
} from "../application/expectation-reservoir.js";
import { counterOf } from "./metrics-observer.js";
import { METRICS, type MetricSpec } from "./metric-catalog.js";

/**
 * The distribution of what finished root executions cost and how long they ran (#1550): three
 * histograms and the soft-limit counter. Labels are the workflow and its start (bounded by the code) —
 * never a tenant, an id or a build; an instrument that throws is a warning, never the execution's failure.
 */

const histogramOf = (meter: Meter, spec: MetricSpec): Histogram =>
  meter.createHistogram(spec.name, {
    unit: spec.unit,
    description: spec.description,
    ...(spec.buckets === undefined
      ? {}
      : { advice: { explicitBucketBoundaries: [...spec.buckets] } }),
  });

/** Records the figures of each execution that finished; the ones that ended otherwise are not a distribution of what a call costs. */
export function executionFiguresOn(meter: Meter, log: FrameworkLog): (ended: EndedFigures) => void {
  const duration = histogramOf(meter, METRICS.executionActiveDuration);
  const tokens = histogramOf(meter, METRICS.executionOutputTokens);
  const spend = histogramOf(meter, METRICS.executionSpend);
  return (ended) => {
    if (ended.status !== ExecutionHistoryStatus.Finished) return;
    const labels = { workflow: ended.workflow, start: ended.start };
    try {
      duration.record(ended.summary.activeDurationMs / 1000, labels);
      tokens.record(ended.summary.outputTokens, labels);
      spend.record(ended.summary.totalUsd, labels);
    } catch (error) {
      log.warn(
        "metrics.execution-unrecorded",
        `an execution's figures were not recorded: ${String(error)}`,
      );
    }
  };
}

/** Counts each soft-limit breach by workflow, start and dimension. */
export function softLimitCounterOn(
  meter: Meter,
  log: FrameworkLog,
): (breach: { workflow: string; start: string; dimension: string }) => void {
  const exceeded = counterOf(meter, METRICS.executionSoftLimitExceeded);
  return (breach) => {
    try {
      exceeded.add(1, breach);
    } catch (error) {
      log.warn(
        "metrics.soft-limit-uncounted",
        `a soft-limit count was not added: ${String(error)}`,
      );
    }
  };
}

/** The two sinks the instance's expectations tell (#1550): the histograms of a finished run and the soft-limit counter. */
export const executionMetersOn = (
  meter: Meter,
  log: FrameworkLog,
): Pick<ExpectationRecorderParts, "onEnded" | "onSoftLimit"> => ({
  onEnded: executionFiguresOn(meter, log),
  onSoftLimit: softLimitCounterOn(meter, log),
});
