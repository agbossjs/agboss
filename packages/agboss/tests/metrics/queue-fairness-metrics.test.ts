/**
 * #1616 AC4: `agboss.cluster.queue.tenants_active` counts the tenants with a queued or running root or child — a number, read
 * from the store, the same on every instance — and `agboss.instance.queue.quota_skips` counts a claim a cap held back with
 * two labels only, `queue` and `scope`: no tenant is in any label of either.
 */
import { describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { QueueFairnessWiring } from "../../src/app/remote/queue-fairness-wiring.js";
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
      (skip) => {
        counter.add(1, { ...skip });
      },
    );
    wiring.entered("acme");

    const look = (waiting: () => Promise<number>) =>
      wiring.skippedWhileWaiting("root", wiring.claim("root"), waiting);
    await look(() => Promise.resolve(2));
    await look(() => Promise.resolve(1));
    wiring.left("acme");
    await look(() => Promise.resolve(1));
    // no row waits, or the store cannot say: no cap held anything back
    await look(() => Promise.resolve(0));
    await look(() => Promise.reject(new Error("the store is down")));

    const points = (await collect(meter)).get(SKIPS)?.points ?? [];
    expect(points).toHaveLength(2);
    expect(points).toContainEqual({ attributes: { queue: "root", scope: "instance" }, value: 2 });
    expect(points).toContainEqual({ attributes: { queue: "root", scope: "cluster" }, value: 1 });
    expect(JSON.stringify(points)).not.toContain("acme");
  });
});
