import type {
  BatchObservableCallback,
  Meter,
  Observable,
  ObservableGauge,
} from "@opentelemetry/api";
import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { OutboundCallRepository } from "../infrastructure/outbound-call.repository.js";
import { METRICS, type MetricSpec } from "./metric-catalog.js";

/**
 * The cluster's calls with no known outcome as gauges (#1843): how many wait, and how long the oldest has — one read
 * of the shared store per collection. A call that is being sent now is one of them, so a dashboard alerts on the age.
 */

/** What the gauges read. */
export interface PendingCallMetricSources {
  readonly outboundCalls?: Pick<OutboundCallRepository, "pendingSince"> | undefined;
  readonly clock: Clock;
  readonly log: FrameworkLog;
}

const gaugeOf = (meter: Meter, spec: MetricSpec): ObservableGauge =>
  meter.createObservableGauge(spec.name, { unit: spec.unit, description: spec.description });

/** The two gauges; a failed read reports neither, and warns once per streak. */
export function pendingCallGaugesOf(
  meter: Meter,
  { outboundCalls, clock, log }: PendingCallMetricSources,
): { readonly callback: BatchObservableCallback; readonly observables: Observable[] } {
  const pending = gaugeOf(meter, METRICS.pendingCalls);
  const oldest = gaugeOf(meter, METRICS.oldestPendingCallAge);
  let isFailing = false;
  const callback: BatchObservableCallback = async (result) => {
    if (outboundCalls === undefined) return;
    try {
      const now = clock.now();
      const calls = await outboundCalls.pendingSince(now);
      isFailing = false;
      const from = calls.oldest?.attemptStartedAt ?? calls.oldest?.recordedAt;
      const age = from === undefined ? 0 : Math.max(0, now.getTime() - Date.parse(from)) / 1000;
      result.observe(pending, calls.count);
      result.observe(oldest, age);
    } catch (error) {
      if (!isFailing) {
        const message = `the pending outbound calls could not be counted for the metrics: ${String(error)}`;
        log.warn("metrics.pending-calls-unreadable", message);
      }
      isFailing = true;
    }
  };
  return { callback, observables: [pending, oldest] };
}
