import { counter, type MetricSpec } from "./metric-spec.js";

/** The metrics of the online experiments (#1665, ADR-0048). */
export const EXPERIMENT_METRICS = {
  shadowDropped: counter(
    "agboss.instance.experiments.shadow_dropped",
    "{execution}",
    "Shadow executions given up so live traffic keeps its room (#1665): rate_limit, circuit_open, max_concurrent or stale",
    ["reason"],
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;
