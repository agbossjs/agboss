import { waitOf } from "../infrastructure/clock.js";
import { componentReportOf } from "./health-probe.js";
import { HealthComponentKind, HealthStatus, type HealthComponentReport } from "./health-check.js";
import type { HealthSources } from "./health-sources.js";

const known = (value: number | null, format: (n: number) => string): string =>
  value === null ? "unknown" : format(value);

/**
 * The expected cost and latency of the instance's starts (#1550): one summary line per start, always `Healthy` — a
 * tail outlier is a mark of the history, never a reason to take the instance out of rotation.
 */
export const expectationsReport = (sources: HealthSources): HealthComponentReport => {
  const reason = (sources.expectations?.expectations() ?? [])
    .map((one) => {
      const { p50, p95, p99 } = one.activeDurationMs;
      const times = [p50, p95, p99].map((value) =>
        known(value, (ms) => `${String(Math.round(ms))} ms`),
      );
      return `${one.start}: n=${String(one.sampleCount)}, active p50/p95/p99 ${times.join("/")}`;
    })
    .join("; ");
  return componentReportOf(
    { name: "execution-expectations", kind: HealthComponentKind.ExecutionExpectations },
    { status: HealthStatus.Healthy, reason },
    waitOf(0),
  );
};
