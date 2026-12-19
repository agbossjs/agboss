import type { Meter } from "@opentelemetry/api";
import type { FrameworkLog } from "../infrastructure/logger.js";
import type { ChannelInboundReport } from "./channel-metrics.js";
import { guardedOf } from "./guarded-metric.js";
import { METRICS } from "./metric-catalog.js";
import { counterOf } from "./metrics-observer.js";
import { histogramOf } from "./model-metrics.js";

/** What an undeclared channel name is counted as. */
export const UNKNOWN_CHANNEL = "unknown";

/** The inbound recording of an instance (#1612): `declared` — the application's `@Channel` names. */
export function channelInboundOn(
  meter: Meter,
  log: FrameworkLog,
  declared: ReadonlySet<string>,
): (report: ChannelInboundReport) => void {
  const inbound = counterOf(meter, METRICS.channelInbound);
  const duration = histogramOf(meter, METRICS.channelInboundDuration);
  const guarded = guardedOf(log, "channel");
  return (report) => {
    guarded(() => {
      const channel = declared.has(report.channel) ? report.channel : UNKNOWN_CHANNEL;
      const { transport, outcome } = report;
      inbound.add(1, { channel, transport, outcome });
      duration.record(Math.max(0, report.durationSeconds), { channel, transport });
    });
  };
}
