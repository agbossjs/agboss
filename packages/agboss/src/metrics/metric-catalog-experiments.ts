import { counter, gauge, type MetricSpec } from "./metric-spec.js";

/** The metrics of the online experiments (#1665, ADR-0048). */
export const EXPERIMENT_METRICS = {
  shadowDropped: counter(
    "agboss.instance.experiments.shadow_dropped",
    "{execution}",
    "Shadow executions given up so live traffic keeps its room (#1665): rate_limit, circuit_open, max_concurrent or stale",
    ["reason"],
  ),
  experimentLooks: counter(
    "agboss.instance.experiments.looks",
    "{look}",
    "Looks of this instance's monitor at the experiments (#1665): done or failed; while the cluster's rate of done is 0, no guardrail is watched",
    ["outcome"],
  ),
  oldestQueued: gauge(
    "agboss.cluster.experiments.oldest_queued.age",
    "s",
    "How long the longest-waiting root queued for a variant's build or profile has waited, shadows aside; one that grows while other roots start has no worker that can run it (aggregate with max)",
  ),
  shadowsQueued: gauge(
    "agboss.cluster.shadows.queued",
    "{execution}",
    "Shadow executions queued over every tenant and instance: mirrored work, in none of the agboss.cluster.roots.* gauges (aggregate with max)",
  ),
  shadowsOldestQueued: gauge(
    "agboss.cluster.shadows.oldest_queued.age",
    "s",
    "How long the longest-waiting queued shadow execution has waited: live work goes first, and one that waits past its experiment's shadowQueueTtl is dropped (aggregate with max)",
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;
