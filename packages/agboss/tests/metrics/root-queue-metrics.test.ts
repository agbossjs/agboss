/**
 * #1614 AC5: the cluster's queued roots, read from the shared root queue: every instance reads the store's count and the
 * longest wait (`max` over the instances is the cluster's value); a store read that fails reports none of them and warns once
 * per streak.
 */
import { describe, expect, it, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { HeldLeaseTally } from "../../src/metrics/held-lease-tally.js";
import { rootGaugesOf } from "../../src/metrics/root-queue-gauges.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { logged, resetLogged } from "../helpers/log.js";
import { SearchStart } from "../app/fixtures/run-input.workflow.js";
import { RootQueueMetricsApplication } from "./fixtures/root-queue-metrics.application.js";
import { acrossInstances, collect, collectAll, instanceMeters } from "./support/metric-reader.js";

const QUEUED = "agboss.cluster.roots.queued";
const OLDEST = "agboss.cluster.roots.oldest_queued.age";
const SKIPPED = "agboss.instance.roots.codec_skipped";
const HELD_BACK = "agboss.instance.roots.held_back";
const INPUT = { text: "find", limit: 3 };

const two = instanceMeters(2);
const test = testWith(RootQueueMetricsApplication, {
  instances: [
    { role: ExecutionRole.Ingress, meterProvider: two[0]?.provider },
    { role: ExecutionRole.Api, meterProvider: two[1]?.provider },
  ],
});
const failing = instanceMeters(1);
const failingStore = testWith(RootQueueMetricsApplication, {
  instances: [{ role: ExecutionRole.Ingress, meterProvider: failing[0]?.provider }],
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

  test("#1689: the roots this instance passes over for a codec it cannot read are a gauge: 0 for a root it reads, the unread root and the thread behind it counted", async ({
    apps,
    clock,
  }) => {
    const [ingress, api] = apps;
    if (ingress === undefined || api === undefined) throw new Error("two instances");
    await ingress.ready();
    await api.ready();
    const queue = ingress.resolve(RootExecutionQueueRepository);
    const head = await ingress.enqueue(SearchStart, INPUT as never);
    await ingress.enqueue(SearchStart, INPUT as never, { threadId: head.threadId });
    await ingress.enqueue(SearchStart, INPUT as never);
    await clock.advance(seconds(1));
    const before = await collectAll(two);
    const row = await queue.findByTenantIdAndExecutionId("default", head.executionId);
    if (row === undefined) throw new Error("no row");
    expect(await queue.withdrawQueuedByExecutionId("default", head.executionId)).toBe(true);
    await queue.enqueue({ ...row, payloadCodec: "foreign-1" });

    const after = await collectAll(two);

    expect(acrossInstances(before, SKIPPED)).toEqual([0, 0]);
    // the unread head and the later root of its thread; the third root, of another thread, is free
    expect(acrossInstances(after, SKIPPED)).toEqual([2, 2]);
  });

  it("#1609: the roots this instance holds back are a gauge, read without the store", async () => {
    const meters = instanceMeters(1)[0];
    if (meters === undefined) throw new Error("no meter");
    const roots = new HeldLeaseTally().roots;
    const meter = meters.provider.getMeter("held-back");
    const { callback, observables } = rootGaugesOf(meter, {
      rootQueue: { countByStatus: () => Promise.reject(new Error("db down")) },
      heldRoots: roots,
      clock: new VirtualClock(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    meter.addBatchObservableCallback(callback, observables);
    const [one, two] = [new AbortController(), new AbortController()];
    roots.hold(one.signal);
    roots.hold(two.signal);

    expect(acrossInstances([await collect(meters)], HELD_BACK)).toEqual([2]);
    one.abort();
    expect(acrossInstances([await collect(meters)], HELD_BACK)).toEqual([1]);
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
