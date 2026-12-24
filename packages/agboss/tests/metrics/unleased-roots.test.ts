/**
 * #786: the two gauges of the wake demand — every instance reads the application's whole, by queue; one store read serves
 * both; a read that fails leaves a gap, never a 0 that an autoscaler takes for an idle cluster.
 */
import { describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import {
  ExecutionRecordRepository,
  type InMemoryExecutionRecordRepository,
} from "../../src/infrastructure/execution-record.repository.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { REFUSED_BY_FAILURE } from "../../src/infrastructure/wake-refusal-waits.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { testWith } from "../../src/testing/index.js";
import { demandByQueue } from "../../src/metrics/cluster-demand-gauges.js";
import { logged, resetLogged } from "../helpers/log.js";
import { SearchStart } from "../app/fixtures/run-input.workflow.js";
import { RootQueueMetricsApplication } from "./fixtures/root-queue-metrics.application.js";
import { acrossInstances, collect, collectAll, instanceMeters } from "./support/metric-reader.js";

const UNLEASED = "agboss.cluster.roots.unleased";
const WAKE = "agboss.cluster.wake_demand";
const UNCLAIMABLE = "agboss.cluster.roots.unclaimable";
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

describe("#786: the wake demand gauges", () => {
  test("every instance reads the whole demand, one value per queue, tier default", async ({
    apps,
  }) => {
    const [ingress, api] = apps;
    if (ingress === undefined || api === undefined) throw new Error("two instances");
    await ingress.ready();
    await api.ready();
    await ingress.enqueue(SearchStart, INPUT as never);
    await ingress.enqueue(SearchStart, INPUT as never);

    const collections = await collectAll(two);

    expect(acrossInstances(collections, UNLEASED)).toEqual([0, 0]);
    for (const collected of collections)
      expect(collected.get(WAKE)?.points.map((point) => [point.attributes, point.value])).toEqual([
        [{ queue: "roots", tier: "default" }, 2],
        [{ queue: "children", tier: "default" }, 0],
        [{ queue: "pauses", tier: "default" }, 0],
        [{ queue: "holds", tier: "default" }, 0],
        [{ queue: "schedules", tier: "default" }, 0],
        [{ queue: "erasures", tier: "default" }, 0],
      ]);
  });

  failingStore(
    "a failed read reports neither gauge, warns once per streak, and reads again once the store answers",
    async ({ app }) => {
      resetLogged();
      await app.ready();
      const [meter] = failing;
      if (meter === undefined) throw new Error("no meter");
      const records = app.resolve(ExecutionRecordRepository) as InMemoryExecutionRecordRepository;
      const read = vi
        .spyOn(records, "countUnleasedRunningRoots")
        .mockRejectedValue(new Error("db down"));

      const first = await collect(meter);
      await collect(meter);

      expect(first.get(UNLEASED)?.points ?? []).toEqual([]);
      expect(first.get(WAKE)?.points ?? []).toEqual([]);
      const warned = () =>
        logged.filter((entry) => entry.code === "metrics.cluster-demand-unreadable");
      expect(warned()).toHaveLength(1);
      read.mockClear();
      read.mockResolvedValue({ unleasedRunningRoots: 3, unfinishedMoves: 1, clusterLeased: [] });
      const back = await collect(meter);
      expect(read).toHaveBeenCalledTimes(1);
      expect(acrossInstances([back], UNLEASED)).toEqual([3]);
      expect(back.get(WAKE)?.points[0]?.value).toBe(4);
      read.mockRejectedValue(new Error("db down again"));
      await collect(meter);
      expect(warned()).toHaveLength(2);
    },
  );

  failingStore(
    "a queued root pinned to a build nobody registered wakes nobody: its own gauge counts it, one warning per streak",
    async ({ app }) => {
      resetLogged();
      await app.ready();
      const [meter] = failing;
      if (meter === undefined) throw new Error("no meter");
      const queue = app.resolve(RootExecutionQueueRepository);
      const stateOf = (collected: Awaited<ReturnType<typeof collect>>) =>
        collected.get(UNCLAIMABLE)?.points.map((point) => [point.attributes, point.value]);
      const warned = () =>
        logged.filter((entry) => entry.code === "roots.pinned-build-unregistered");
      await collect(meter);
      expect(warned()).toEqual([]);

      await queue.enqueue(queuedRoot("root-lost", { targetBuildId: "build-gone" }));
      const collected = await collect(meter);
      await collect(meter);

      expect(collected.get(WAKE)?.points[0]?.value).toBe(0);
      expect(stateOf(collected)).toEqual([
        [{ state: "unregistered" }, 1],
        [{ state: "offline" }, 0],
      ]);
      expect(warned()).toHaveLength(1);
      expect(warned()[0]?.message).toContain("1 queued execution(s)");

      await queue.withdrawQueuedByExecutionId("default", "root-lost");
      expect(stateOf(await collect(meter))?.[0]?.[1]).toBe(0);
      await queue.enqueue(queuedRoot("root-lost-2", { targetBuildId: "build-gone" }));
      await collect(meter);
      expect(warned()).toHaveLength(2);
    },
  );

  failingStore(
    "work a worker refused is counted by kind and reason beside the demand it is hidden from",
    async ({ app }) => {
      await app.ready();
      const [meter] = failing;
      if (meter === undefined) throw new Error("no meter");
      const leases = app.resolve(ExecutionLeaseRepository);
      await app
        .resolve(RootExecutionQueueRepository)
        .enqueue(queuedRoot("root-left", { threadId: "thread-left" }));
      const refusedOf = (collected: Awaited<ReturnType<typeof collect>>) =>
        collected.get("agboss.cluster.work.refused")?.points ?? [];
      expect(refusedOf(await collect(meter))).toEqual([]);

      const row = { kind: WakeRefusalKind.QueuedRoot, tenantId: "default", rowId: "root-left" };
      const version = definedOf(await leases.wakeVersionOf?.(row), "the row's version");
      await leases.refuseWake?.({
        ...{ ...row, rootExecutionId: "root-left", application: "", version },
        ...{ reason: WakeRefusalReason.Failed, wait: REFUSED_BY_FAILURE },
      });
      const collected = await collect(meter);

      expect(refusedOf(collected).map(({ attributes, value }) => [attributes, value])).toEqual([
        [{ kind: WakeRefusalKind.QueuedRoot, reason: WakeRefusalReason.Failed }, 1],
      ]);
    },
  );

  test("every source is under exactly one queue: the sum over the label is the total", () => {
    const demand = {
      unleasedRunningRoots: 1,
      unfinishedMoves: 2,
      queuedRoots: 4,
      queuedChildren: 8,
      unleasedRunningChildren: 16,
      dueSchedules: 32,
      duePauseActions: 64,
      unfinishedErasures: 128,
      dueHoldActions: 256,
      totalWakeDemand: 511,
    };
    expect(demandByQueue(demand)).toEqual({
      roots: 7,
      children: 24,
      pauses: 64,
      holds: 256,
      schedules: 32,
      erasures: 128,
    });
  });
});
