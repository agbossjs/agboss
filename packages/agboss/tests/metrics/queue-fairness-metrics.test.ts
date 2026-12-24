/**
 * #1616 AC4: `agboss.cluster.queue.tenants_active` counts the tenants with a queued or running root or child — a number, read
 * from the store, the same on every instance — and `agboss.instance.queue.quota_skips` counts a claim a cap held back with
 * two labels only, `queue` and `scope`: no tenant is in any label of either.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { QueueFairnessWiring } from "../../src/app/remote/queue-fairness-wiring.js";
import type { QueueClaimFairness } from "../../src/infrastructure/tenant-fairness.js";
import { MetricKind, METRICS } from "../../src/metrics/metric-catalog.js";
import { counterOf } from "../../src/metrics/metrics-observer.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { testWith } from "../../src/testing/index.js";
import { SearchStart } from "../app/fixtures/run-input.workflow.js";
import { RootQueueMetricsApplication } from "./fixtures/root-queue-metrics.application.js";
import {
  acrossInstances,
  collect,
  collectAll,
  instanceMeter,
  instanceMeters,
} from "./support/metric-reader.js";

const TENANTS = "agboss.cluster.queue.tenants_active";
const SKIPS = "agboss.instance.queue.quota_skips";
const INPUT = { text: "find", limit: 3 };

const two = instanceMeters(2);
const test = testWith(RootQueueMetricsApplication, {
  instances: [
    { role: ExecutionRole.Ingress, meterProvider: two[0]?.provider },
    { role: ExecutionRole.Api, meterProvider: two[1]?.provider },
  ],
});

describe("#1616 AC4: the queue's tenants", () => {
  test("AC4: roots of two tenants queued: every instance reads 2, the same", async ({ apps }) => {
    const [ingress, api] = apps;
    if (ingress === undefined || api === undefined) throw new Error("two instances");
    await ingress.ready();
    await api.ready();
    expect(acrossInstances(await collectAll(two), TENANTS)).toEqual([0, 0]);
    await ingress.enqueue(SearchStart, INPUT as never);
    await ingress.enqueue(SearchStart, INPUT as never);
    await ingress.enqueue(SearchStart, INPUT as never, { tenant: { tenantId: "acme" } });

    const collections = await collectAll(two);

    expect(acrossInstances(collections, TENANTS)).toEqual([2, 2]);
    for (const collected of collections)
      expect(
        collected.get(TENANTS)?.points.every((point) => Object.keys(point.attributes).length === 0),
      ).toBe(true);
  });
});

describe("#1616 AC4: the skips a cap counts", () => {
  it("are in the catalog with two labels, the queue and the scope, and no tenant", () => {
    expect(METRICS.queueQuotaSkips).toMatchObject({
      name: SKIPS,
      kind: MetricKind.Counter,
      labels: ["queue", "scope"],
    });
    expect(METRICS.queueTenantsActive).toMatchObject({ name: TENANTS, labels: [] });
  });

  it("a claim a cap held back is counted by its queue and the cap's scope", async () => {
    const meter = instanceMeter();
    const counter = counterOf(meter.provider.getMeter("test"), METRICS.queueQuotaSkips);
    const wiring = new QueueFairnessWiring(
      {
        balancing: QueueBalancingStrategy.TenantRoundRobin,
        maxConcurrentPerTenant: 2,
        maxConcurrentPerTenantOnInstance: 1,
      },
      {
        onSkip: (skip) => {
          counter.add(1, { ...skip });
        },
      },
    );
    const row = { tenantId: "acme", executionId: "r-1" };
    /** A queue with `queued` rows, all of one tenant: they may run now under a share `isOpen` says so of. */
    const look = (queued: number, isOpen: (share: QueueClaimFairness) => boolean) =>
      wiring.skippedWhileWaiting("root", {
        countByStatus: () => Promise.resolve({ queued, running: 0, oldestQueuedAt: undefined }),
        hasQueuedUnderCap: (share) => Promise.resolve(isOpen(share)),
      });
    wiring.entered(row);
    // the cluster has a place, this instance has none
    await look(2, (share) => share.excludeTenantIds === undefined);
    await look(1, (share) => share.excludeTenantIds === undefined);
    // the cluster has none
    await look(1, () => false);
    // the row may run now, so something else held it: its build, its codec
    await look(1, () => true);
    wiring.left(row);
    await look(1, () => false);
    // no row waits, or the store cannot say: no cap held anything back
    await look(0, () => false);
    await wiring.skippedWhileWaiting("root", {
      countByStatus: () => Promise.reject(new Error("the store is down")),
    });

    const points = (await collect(meter)).get(SKIPS)?.points ?? [];
    expect(points).toHaveLength(2);
    expect(points).toContainEqual({ attributes: { queue: "root", scope: "instance" }, value: 2 });
    expect(points).toContainEqual({ attributes: { queue: "root", scope: "cluster" }, value: 2 });
    expect(JSON.stringify(points)).not.toContain("acme");
  });
});
