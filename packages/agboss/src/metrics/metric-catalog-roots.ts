import { counter, gauge, labelledGauge, type MetricSpec } from "./metric-spec.js";

/** The root queue's metrics (#1614, #1689), split out of the catalog for the line limit. */
export const ROOT_METRICS = {
  rootsQueued: gauge(
    "agboss.cluster.roots.queued",
    "{execution}",
    "Root executions accepted by app.enqueue on any instance and waiting for a worker, over the whole application (aggregate with max)",
  ),
  rootsPaused: gauge(
    "agboss.cluster.roots.paused",
    "{execution}",
    "Root executions accepted by app.enqueue and paused by app.pause before they began, over the whole application: they wait for app.unpause, not for a worker; 0 when none (aggregate with max)",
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
  rootsUnleased: gauge(
    "agboss.cluster.roots.unleased",
    "{execution}",
    "Root executions running with no live lease — handed over, crashed, or answered and not taken yet — over the whole application; held ones are not counted, one an operator paused only until a worker wrote that it rests (aggregate with max)",
  ),
  rootsUnclaimable: labelledGauge(
    "agboss.cluster.roots.unclaimable",
    "{execution}",
    "Queued root executions pinned to a build with no live worker, which wake no other build's pool, by state: unregistered (no such build: nobody can take them), offline (a registered build at zero workers) (aggregate with max by state)",
    ["state"],
  ),
  workRefused: labelledGauge(
    "agboss.cluster.work.refused",
    "{work}",
    "Work a worker looked at and did not do, by kind and reason: incompatible or unknown (another build has to take it), failed or blocked (tried again after a growing wait); until then it is not in the wake demand of the pools it is kept from (aggregate with max by kind and reason)",
    ["kind", "reason"],
  ),
  wakeDemand: labelledGauge(
    "agboss.cluster.wake_demand",
    "{work}",
    "Work of the whole application that needs a live worker, by queue: roots, children, pauses, holds, schedules, erasures; the sum is app.readClusterDemand().totalWakeDemand (aggregate with max by queue and tier, then sum)",
    ["queue", "tier"],
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;
