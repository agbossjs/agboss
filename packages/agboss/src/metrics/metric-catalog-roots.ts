import { counter, gauge, type MetricSpec } from "./metric-spec.js";

/** The root queue's metrics (#1614, #1689), split out of the catalog for the line limit. */
export const ROOT_METRICS = {
  rootsQueued: gauge(
    "agboss.cluster.roots.queued",
    "{execution}",
    "Root executions accepted by app.enqueue on any instance and waiting for a worker, over the whole application (aggregate with max)",
  ),
  rootsCodecSkipped: gauge(
    "agboss.instance.roots.codec_skipped",
    "{execution}",
    "Queued roots this instance passes over because it has no decoder for the compression codec of their payload, and the later roots of their threads that wait behind them; 0 when none (aggregate with max)",
  ),
  rootsHeldBack: gauge(
    "agboss.instance.roots.held_back",
    "{execution}",
    "Queued roots this instance claimed and holds back before the next try, since a store did not answer before they began; 0 when none (aggregate with sum)",
  ),
  rootsOldestQueued: gauge(
    "agboss.cluster.roots.oldest_queued.age",
    "s",
    "How long the longest-waiting queued root has waited; 0 when none (aggregate with max)",
  ),
  queueTenantsActive: gauge(
    "agboss.cluster.queue.tenants_active",
    "{tenant}",
    "Tenants with at least one queued or running root or child in the durable queues (#1616): a count, never a tenant; with the two queues on two stores, the larger of their counts, so a tenant in only one of them may be missed (aggregate with max)",
  ),
  queueQuotaSkips: counter(
    "agboss.instance.queue.quota_skips",
    "{look}",
    "Looks of this instance at a queue that found rows waiting and a free step slot, yet claimed none because every waiting tenant was at its concurrency cap (#1616; a row its build may not start is no skip): `queue` is root or child, `scope` is cluster (maxConcurrentPerTenant holds them all) or instance (maxConcurrentPerTenantOnInstance does)",
    ["queue", "scope"],
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;
