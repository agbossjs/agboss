/**
 * #1615, #786: a pool at zero is woken for its schedules. A due slot is part of the wake demand while no worker is there, for
 * the call and for the gauges alike, and leaves it once a worker decided on the slot. And a slot queued in this process begins
 * at once, also when the answer of its save was lost (#1865).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { isRootThere } from "../../src/app/scheduled-root-look.js";
import {
  applicationDemandOf,
  rememberOwnBuild,
  type DemandStores,
} from "../../src/application/cluster-demand.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import {
  pass,
  ranSlots,
  resetRuns,
  runs,
  scheduledApplication,
  scheduleWith,
} from "./fixtures/firing.application.js";

const SLOT = "2026-01-05T09:05:00.000Z";

beforeEach(resetRuns);

/** What the gauges of an instance of `app` read. */
const gaugesOf = (app: TestApp, clock: DemandStores["clock"]) => {
  const stores = {
    records: app.resolve(ExecutionRecordRepository),
    pausedExecutions: app.resolve(PausedExecutionRepository),
    rootQueue: app.resolve(RootExecutionQueueRepository),
    childQueue: app.resolve(ChildExecutionQueueRepository),
    executionLeases: app.resolve(ExecutionLeaseRepository),
    schedules: app.resolve(ScheduleRepository),
    clock,
  };
  rememberOwnBuild(stores, { application: "scheduled-application", sources: {} } as never);
  return applicationDemandOf(stores, undefined);
};

describe.each(["memory", "sqlite"] as const)("#1615: a pool at zero (%s)", (on) => {
  testWith(scheduledApplication(on, [scheduleWith()]), {
    storage: "listed",
    instances: [
      { role: ExecutionRole.Ingress },
      { role: ExecutionRole.Worker },
      { role: ExecutionRole.Worker },
    ],
  })(
    "is asked for one worker by a due schedule, and by nothing once the slot was fired",
    async ({ apps, clock }) => {
      const [ingress, first, second] = apps;
      if (ingress === undefined || first === undefined || second === undefined)
        throw new Error("the test runs three instances");
      await ingress.ready();
      await first.ready();
      await pass(clock, seconds(10));
      expect(await ingress.readClusterDemand()).toMatchObject({ totalWakeDemand: 0 });
      await first.close();

      await clock.advance(minutes(5));

      const due = { dueSchedules: 1, totalWakeDemand: 1 };
      expect(ranSlots()).toEqual([]);
      expect(await ingress.readClusterDemand()).toMatchObject(due);
      expect(await gaugesOf(ingress, clock)()).toMatchObject(due);
      // the pool of a canary is not woken for them
      expect(await ingress.readClusterDemand({ buildId: "canary" })).toMatchObject({
        totalWakeDemand: 0,
      });

      await second.ready();
      await pass(clock, seconds(30));

      expect(ranSlots()).toEqual([SLOT]);
      expect(await ingress.readClusterDemand()).toMatchObject({
        dueSchedules: 0,
        totalWakeDemand: 0,
      });
    },
  );
});

describe("#1865: a slot's root wakes the workers of its own process", () => {
  testWith(scheduledApplication("sqlite", [scheduleWith()]), {
    storage: "listed",
    instances: [{ role: ExecutionRole.Worker }],
  })(
    "begins with the look that queued it, also when the save landed and its answer was lost",
    async ({ app, clock }) => {
      await app.ready();
      const queue = app.resolve(RootExecutionQueueRepository);
      const commit = queue.enqueue.bind(queue);
      const queuedAt: number[] = [];
      vi.spyOn(queue, "enqueue").mockImplementationOnce(async (row) => {
        await commit(row);
        queuedAt.push(clock.now().getTime());
        throw new StoreError.OutcomeUnknown({
          store: "TestStore",
          operation: "enqueue",
          source: StoreOutcomeSource.Transport,
          cause: new Error("connection reset"),
        });
      });

      await pass(clock, minutes(6));

      expect(ranSlots()).toEqual([SLOT]);
      expect(runs.began.map(({ from }) => from)).toEqual(queuedAt);
    },
  );

  it("is told by a claimer that finds the root of a dead one still queued, not for one at work", async () => {
    const woken = vi.fn();
    const stop = remoteChildSignals.onRootQueued(woken);
    const root = { tenantId: "default", executionId: "r-1" };
    const holding = (status: ExecutionRecordStatus) => ({
      rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve({ status } as never) },
      statusOf: () => Promise.resolve(undefined),
    });

    expect(await isRootThere(holding(ExecutionRecordStatus.Running), root)).toBe(true);
    expect(woken).not.toHaveBeenCalled();
    expect(await isRootThere(holding(ExecutionRecordStatus.Queued), root)).toBe(true);
    stop();

    expect(woken).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["is gone", undefined],
    ["still says queued", "queued"],
  ])(
    "#1689: an erased root is not there, its row only keeps the slot: its record %s",
    async (_, status) => {
      const root = { tenantId: "default", executionId: "execution-1" };
      const onFound = vi.fn(() => Promise.resolve());
      const row = { ...root, status: ExecutionRecordStatus.Cancelled, erased: true };
      const rootQueue = { findByTenantIdAndExecutionId: () => Promise.resolve(row as never) };

      const stores = { rootQueue, statusOf: () => Promise.resolve(status), onFound };
      expect(await isRootThere(stores, root)).toBe(false);
      expect(onFound).not.toHaveBeenCalled();
    },
  );
});
