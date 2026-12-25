import type { Counter, Meter } from "@opentelemetry/api";
import { METRICS } from "./metric-catalog.js";
import { counterOf } from "./metrics-observer.js";

/** The counters of what an instance did on its own, on its meter. */
export interface OwnCounters {
  /** An execution left to a newer build, for a snapshot format this one does not read (#1465). */
  readonly resumeSkippedNewerFormat: Counter;
  /** A pause whose answer does not fit this build's form, left to another build (#1614). */
  readonly resumeSkippedAnswer: Counter;
  /** What the hold policy did on its own (#1552). */
  readonly holdPolicyActions: Counter;
  /** A claim a tenant's cap held back (#1616). */
  readonly quotaSkips: Counter;
  /** A shadow execution given up for live traffic (#1665). */
  readonly shadowDropped: Counter;
  /** A look of the experiments' monitor, done or failed (#1665). */
  readonly experimentLooks: Counter;
}

export const ownCountersOn = (meter: Meter): OwnCounters => ({
  resumeSkippedNewerFormat: counterOf(meter, METRICS.resumeSkippedNewerFormat),
  resumeSkippedAnswer: counterOf(meter, METRICS.resumeSkippedAnswer),
  holdPolicyActions: counterOf(meter, METRICS.holdPolicyActions),
  quotaSkips: counterOf(meter, METRICS.queueQuotaSkips),
  shadowDropped: counterOf(meter, METRICS.shadowDropped),
  experimentLooks: counterOf(meter, METRICS.experimentLooks),
});
