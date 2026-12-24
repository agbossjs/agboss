import { gauge, type MetricSpec } from "./metric-spec.js";

/** The metrics of the calls whose outcome nobody knows yet (#1843). */
export const CALL_METRICS = {
  pendingCalls: gauge(
    "agboss.cluster.outbound_calls.pending",
    "{call}",
    "Outbound calls with no known outcome now, one that is being sent included, over the whole application (#1843; aggregate with max)",
  ),
  oldestPendingCallAge: gauge(
    "agboss.cluster.outbound_calls.oldest_pending.age",
    "s",
    "How long the oldest outbound call with no known outcome has waited since its last attempt started; 0 when none (#1843; aggregate with max)",
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;
