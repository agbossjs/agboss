/**
 * #1614 AC5: the cluster's queued roots, read from the shared root queue: every instance reads the store's count and the
 * longest wait (`max` over the instances is the cluster's value); a store read that fails reports none of them and warns once
 * per streak.
 */
import { describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { logged, resetLogged } from "../helpers/log.js";
import { SearchStart } from "../app/fixtures/run-input.workflow.js";
import { RootQueueMetricsApplication } from "./fixtures/root-queue-metrics.application.js";
import { acrossInstances, collect, collectAll, instanceMeters } from "./support/metric-reader.js";

const QUEUED = "agboss.cluster.roots.queued";
const OLDEST = "agboss.cluster.roots.oldest_queued.age";
const INPUT = { text: "find", limit: 3 };

const two = instanceMeters(2);
const test = testWith(RootQueueMetricsApplication, {
  instances: [
    { role: ExecutionRole.Ingress, meterProvider: two[0]?.provider as never },
    { role: ExecutionRole.Api, meterProvider: two[1]?.provider as never },
  ],
});
const failing = instanceMeters(1);
const failingStore = testWith(RootQueueMetricsApplication, {
  instances: [{ role: ExecutionRole.Ingress, meterProvider: failing[0]?.provider as never }],
});

describe("#1614 AC5: root queue gauges", () => {
  test("AC5: three queued roots with no worker: every instance reads 3, never 6, and the longest wait", async ({
    apps,
    clock,
  }) => {
    const [ingress, api] = apps;
    if (ingress === undefined || api === undefined) throw new Error("two instances");
    await ingress.ready();
    await api.ready();
    for (let index = 0; index < 3; index += 1) await ingress.enqueue(SearchStart, INPUT as never);
    await clock.advance(seconds(42));

    const collections = await collectAll(two);

    expect(acrossInstances(collections, QUEUED)).toEqual([3, 3]);
    const ages = acrossInstances(collections, OLDEST);
    expect(new Set(ages).size).toBe(1);
    expect(ages[0]).toBeGreaterThanOrEqual(42);
    const store = await ingress.resolve(RootExecutionQueueRepository).countByStatus();
    expect(Math.max(...acrossInstances(collections, QUEUED).map(Number))).toBe(store.queued);
  });

  failingStore(
    "AC5: a failed root queue read reports no root value, and warns once per streak",
    async ({ app }) => {
      resetLogged();
      await app.ready();
      const queue = app.resolve(RootExecutionQueueRepository);
      const read = vi.spyOn(queue, "countByStatus").mockRejectedValue(new Error("db down"));
      const [meter] = failing;
      if (meter === undefined) throw new Error("no meter");

      const first = await collect(meter);
      await collect(meter);

      expect(first.get(QUEUED)?.points ?? []).toEqual([]);
      expect(first.get(OLDEST)?.points ?? []).toEqual([]);
      const warned = () => logged.filter((entry) => entry.code === "metrics.root-queue-unreadable");
      expect(warned()).toHaveLength(1);
      read.mockRestore();
      expect(acrossInstances([await collect(meter)], QUEUED)).toEqual([0]);
    },
  );
});
