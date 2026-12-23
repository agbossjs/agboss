import type { Counter, Meter } from "@opentelemetry/api";
import { METRICS } from "./metric-catalog.js";
import { counterOf } from "./metrics-observer.js";

/** The counters of what an instance did on its own, on its meter. */
export interface OwnCounters {
  /** An execution left to a newer build, for a snapshot format this one does not read (#1465). */
  readonly resumeSkippedNewerFormat: Counter;
  /** What the hold policy did on its own (#1552). */
  readonly holdPolicyActions: Counter;
  /** A shadow execution given up for live traffic (#1665). */
  readonly shadowDropped: Counter;
}

export const ownCountersOn = (meter: Meter): OwnCounters => ({
  resumeSkippedNewerFormat: counterOf(meter, METRICS.resumeSkippedNewerFormat),
  holdPolicyActions: counterOf(meter, METRICS.holdPolicyActions),
  shadowDropped: counterOf(meter, METRICS.shadowDropped),
});
