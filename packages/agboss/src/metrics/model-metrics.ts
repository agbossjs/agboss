import type { Counter, Histogram, Meter } from "@opentelemetry/api";
import { currentFrame } from "../flow/context/frame.js";
import type { UsageRecord } from "../finops/usage.js";
import { listenToUsage } from "../finops/usage-listener.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ModelMeters } from "./call-meters.js";
import { guardedOf } from "./guarded-metric.js";
import { METRICS, type MetricSpec } from "./metric-catalog.js";
import { counterOf } from "./metrics-observer.js";

/**
 * The model provider meters (#1612): called by the model-call wrapper, the provider gates, the usage
 * records and the observer hooks. Labels are the serving provider (a name the code owns), the model —
 * bounded by the application's declared models, anything else is `other` — the operation and the
 * outcome (enums), the workflow (the application's names): never an id, a tenant or an error text.
 */

/** What an unexpected model string a custom transport answers with becomes. */
export const OTHER_MODEL = "other";

export const histogramOf = (meter: Meter, spec: MetricSpec): Histogram =>
  meter.createHistogram(spec.name, {
    unit: spec.unit,
    description: spec.description,
    ...(spec.buckets === undefined
      ? {}
      : { advice: { explicitBucketBoundaries: [...spec.buckets] } }),
  });

/** The workflow of the step running now; empty outside one (an app-level call). */
export const currentWorkflowName = (): string => currentFrame()?.execution.workflow.name ?? "";

/** What the meters of one instance share: its meter, its log's guard and the bound of the `model` label. */
interface Shared {
  readonly meter: Meter;
  readonly guarded: ReturnType<typeof guardedOf>;
  readonly modelOf: (model: string) => string;
}

/** The meters of a call that ended and of its usage: the call, its duration, its first token, its tokens and USD. */
function callPartOf({ meter, guarded, modelOf }: Shared): Pick<ModelMeters, "call" | "usage"> {
  const calls: Counter = counterOf(meter, METRICS.modelCalls);
  const duration = histogramOf(meter, METRICS.modelCallDuration);
  const ttft = histogramOf(meter, METRICS.modelTtft);
  const tokens = counterOf(meter, METRICS.modelTokens);
  const spend = counterOf(meter, METRICS.modelSpend);
  /** The billed tokens of a record, disjoint: uncached input, output, cache reads, cache writes. */
  const tokensOf = (record: UsageRecord): readonly (readonly [string, number])[] => [
    ["input", Math.max(0, record.inputTokens - record.cacheReadTokens - record.cacheWriteTokens)],
    ["output", record.outputTokens],
    ["cache_read", record.cacheReadTokens],
    ["cache_write", record.cacheWriteTokens],
  ];
  return {
    call: (report) => {
      guarded(() => {
        const { provider, operation } = report;
        const model = modelOf(report.model);
        const workflow = currentWorkflowName();
        calls.add(1, { provider, model, operation, workflow, outcome: report.outcome });
        duration.record(report.seconds, { provider, model, operation });
        if (report.ttftSeconds !== undefined) ttft.record(report.ttftSeconds, { provider, model });
      });
    },
    usage: (record) => {
      guarded(() => {
        const labels = {
          provider: record.provider,
          model: modelOf(record.model),
          workflow: currentWorkflowName(),
        };
        for (const [kind, count] of tokensOf(record))
          if (count > 0) tokens.add(count, { ...labels, kind });
        if (record.costUsd > 0) spend.add(record.costUsd, labels);
      });
    },
  };
}

/** The meters of a provider's gate, its breaker and its fallback chain. */
function gatePartOf({ meter, guarded, modelOf }: Shared): Omit<ModelMeters, "call" | "usage"> {
  const queueWait = histogramOf(meter, METRICS.modelQueueWait);
  const throttles = counterOf(meter, METRICS.modelRateLimitThrottles);
  const transitions = counterOf(meter, METRICS.modelCircuitTransitions);
  const fallbacks = counterOf(meter, METRICS.modelFallbacks);
  return {
    queueWait: (provider, seconds) => {
      guarded(() => {
        queueWait.record(seconds, { provider });
      });
    },
    throttled: (provider) => {
      guarded(() => {
        throttles.add(1, { provider });
      });
    },
    transition: (provider, from, to) => {
      guarded(() => {
        transitions.add(1, { provider, from, to });
      });
    },
    fallback: (report) => {
      guarded(() => {
        fallbacks.add(1, {
          from_provider: report.fromProvider,
          to_provider: report.toProvider,
          from_model: modelOf(report.fromModel),
          to_model: modelOf(report.toModel),
          reason: report.reason,
        });
      });
    },
  };
}

/** The meters on `meter`; `known` — the application's declared models (primary, fallback, profile). */
export function modelMetersOn(
  meter: Meter,
  log: FrameworkLog,
  known: ReadonlySet<string>,
): ModelMeters {
  const shared: Shared = {
    meter,
    guarded: guardedOf(log, "model"),
    modelOf: (model) => (known.has(model) ? model : OTHER_MODEL),
  };
  return { ...callPartOf(shared), ...gatePartOf(shared) };
}

/**
 * Counts every usage record a model call makes on the meters of the instance whose step makes it
 * (#1612): the record's tokens and USD, under its serving provider and model. Read off the current
 * step's frame — outside a step (an eval run, a bare call) a record is not counted.
 */
export function countUsageOfCurrentStep(): void {
  listenToUsage((record) => {
    currentFrame()?.execution.observer?.meters?.models.usage(record);
  });
}
