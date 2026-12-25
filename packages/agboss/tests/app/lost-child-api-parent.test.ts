/**
 * #1897: the parent runs on an `Api` instance, in a process of its own, and its child's worker is lost. No worker's process is told
 * that anybody waits for that child, so the parent's instance puts it back in the queue; it runs nothing itself.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { inOwnChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import {
  ChildExecutionQueueRepository,
  ExecutionLeaseRepository,
  ExecutionRole,
  HoldReason,
} from "../../src/index.js";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
} from "../../src/infrastructure/execution-record.repository.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith, type WorkflowFixtures } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  FailingStart,
  HandlingStart,
  LostWorkerApplication,
  LostWorkerSqliteApplication,
  lost,
  PatientApplication,
  PatientSqliteApplication,
  resetLost,
  TellingStart,
} from "./fixtures/lost-other-worker.workflow.js";

sqliteFilePerTest();
beforeEach(resetLost);
afterEach(() => vi.restoreAllMocks());

const { Answered, Running } = ExecutionRecordStatus;
const ITEM = { name: "a", delay: 0, outcome: "ok" };
/** The worker that is lost, the parent, and a worker that starts once the first one is lost. */
const INSTANCES = [{}, { role: ExecutionRole.Api }, {}];
type World = Pick<WorkflowFixtures, "apps" | "clock" | "leases">;

async function pass(clock: VirtualClock, count: number): Promise<void> {
  for (let second = 0; second < count; second += 1) {
    await clock.advance(seconds(1));
    await settle();
  }
}

/** The instance ready in a process of its own: what is called in it wakes, and is woken by, that process alone. */
const processOf = (app: TestApp): Promise<<T>(call: () => T) => T> =>
  inOwnChildSignals(async () => {
    await app.ready();
    return AsyncLocalStorage.snapshot();
  });

interface Watched {
  readonly worker: TestApp;
  readonly parent: TestApp;
  readonly queue: ChildExecutionQueueRepository;
  readonly childId: () => string | undefined;
}

/** The child of a parent on the `Api` instance is queued; the first instance claims it at its next sweep, 2 s from now. */
async function queued(
  { apps, clock }: World,
  start: Class,
  deadline?: Milliseconds,
  /** Runs before the call, when no worker can have claimed the child yet. */
  watch?: (parties: Watched) => void,
) {
  const [worker, parent, healthy] = [instance(apps, 0), instance(apps, 1), instance(apps, 2)];
  await processOf(worker);
  const inParent = await processOf(parent);
  // the worker's process hears of the child at its own sweep only, every 30 s: the next one is 2 s away
  await pass(clock, 28);
  const queue = parent.resolve(ChildExecutionQueueRepository);
  const saves = vi.spyOn(queue, "saveIfAbsent");
  watch?.({ worker, parent, queue, childId: () => saves.mock.calls[0]?.[0].executionId });
  const options = deadline === undefined ? {} : { deadline };
  const call = inParent(() => execute(parent, start, ITEM, options)).catch(
    (error: unknown) => error,
  );
  await until(() => saves.mock.calls.length > 0, "the child is queued");
  const row = saves.mock.calls[0]?.[0];
  const { rootExecutionId: root = "", executionId: child = "" } = row ?? {};
  return {
    worker,
    parent,
    healthy,
    queue,
    call,
    child,
    childOn: async (app: TestApp) =>
      app.resolve(ChildExecutionQueueRepository).findByTenantIdAndExecutionId("default", child),
    rootOn: async (app: TestApp) =>
      (await app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", root))
        ?.status,
  };
}

/** The child of a parent on the `Api` instance is at work on the first instance. */
async function atWork(world: World, start: Class, deadline?: Milliseconds) {
  const { clock, leases } = world;
  const run = await queued(world, start, deadline);
  const { worker } = run;
  await pass(clock, 3);
  await until(() => lost.ran.includes("long"), "the worker's child works");
  return {
    ...run,
    /** The worker's process stands still: it renews nothing and claims nothing. */
    lose: (): void => {
      leases.freeze(worker);
      vi.spyOn(
        worker.resolve(ChildExecutionQueueRepository),
        "claimFirstByStatusQueuedOrderByDepthDesc",
      ).mockResolvedValue(undefined);
      lost.isLong = false;
    },
  };
}

describe.each([
  ["in memory", PatientApplication, LostWorkerApplication, {}],
  ["on SQLite", PatientSqliteApplication, LostWorkerSqliteApplication, { storage: "listed" }],
] as const)("#1897 a lost child of a parent that only takes calls, %s", (...of) => {
  const [, patient, hasty, stores] = of;
  const waits = testWith(patient, { ...stores, instances: INSTANCES });
  const givesUp = testWith(hasty, { ...stores, instances: INSTANCES });

  waits("is put back and finished by a healthy worker", async ({ apps, clock, leases }) => {
    const run = await atWork({ apps, clock, leases }, HandlingStart);
    run.lose();
    await processOf(run.healthy);
    await pass(clock, 60);

    expect(await run.call).toMatchObject({ finish: { name: "handling-workflow-finish" } });
    expect(lost.ran).toEqual(["book", "long", "long", "done", "after"]);
  });

  waits(
    "a worker that claimed it and is slow to take its lease runs it once, or leaves it",
    async ({ apps, clock, leases }) => {
      const order: string[] = [];
      // the worker's sweep may claim the child as soon as it is queued: watched from before the call
      const watch = ({ worker, parent, queue, childId }: Watched): void => {
        // the worker asks for the lease once the parent's instance has given it back
        const taking = worker.resolve(ExecutionLeaseRepository);
        const acquire = taking.acquire.bind(taking);
        vi.spyOn(taking, "acquire").mockImplementation(async (...args) => {
          if (args[1] !== childId()) return acquire(...args);
          await until(() => order.includes("released"), "the lease is given back");
          const lease = await acquire(...args);
          order.push("asked");
          return lease;
        });
        const giving = parent.resolve(ExecutionLeaseRepository);
        const release = giving.release.bind(giving);
        vi.spyOn(giving, "release").mockImplementation(async (lease) => {
          await release(lease);
          if (lease.rootExecutionId === childId()) order.push("released");
        });
        // a return that gives the lease back first meets a worker that is at work on the child by then
        const requeue = queue.requeueIfClaimed.bind(queue);
        vi.spyOn(queue, "requeueIfClaimed").mockImplementation(async (...args) => {
          if (order.includes("released"))
            await until(() => lost.ran.includes("long"), "the worker is at work on the child");
          const isQueued = await requeue(...args);
          order.push("requeued");
          return isQueued;
        });
      };
      const run = await queued({ apps, clock, leases }, HandlingStart, undefined, watch);
      const { parent } = run;
      // in memory nothing tells the refused worker that the child is queued: it claims it at its next sweep, within 30 s
      await pass(clock, 35);
      await until(
        () => lost.ran.includes("long") && order.includes("requeued"),
        "the child is at work, its return over",
      );
      lost.finishLong();
      await pass(clock, 50);

      expect(order.filter((step) => step !== "requeued").slice(0, 2)).toEqual([
        "released",
        "asked",
      ]);
      expect(await run.rootOn(parent)).toBe(Answered);
      expect(await run.call).toMatchObject({ finish: { name: "handling-workflow-finish" } });
      expect(lost.ran).toEqual(["book", "long", "done", "after"]);
    },
  );

  waits("stays its worker's while that one lives", async ({ apps, clock, leases }) => {
    const run = await atWork({ apps, clock, leases }, HandlingStart);
    const requeue = vi.spyOn(run.queue, "requeueIfClaimed");
    const claimed = await run.childOn(run.parent);
    await pass(clock, 90);

    expect(await run.childOn(run.parent)).toMatchObject({
      status: Running,
      claimedAt: claimed?.claimedAt,
    });
    expect(requeue).not.toHaveBeenCalled();
    lost.finishLong();
    await pass(clock, 10);
    await run.call;
    expect(lost.ran).toEqual(["book", "long", "done", "after"]);
  });

  waits(
    "its parent is lost too, just before the child is queued again: another instance ends both",
    async ({ apps, clock, leases }) => {
      const run = await atWork({ apps, clock, leases }, HandlingStart);
      const ends: (() => void)[] = [];
      vi.spyOn(run.queue, "requeueIfClaimed").mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            ends.push(() => {
              reject(new Error("the process is gone"));
            });
          }),
      );
      run.lose();
      for (let second = 0; second < 60 && ends.length === 0; second += 1) await pass(clock, 1);
      expect(ends).toHaveLength(1);
      leases.freeze(run.parent);
      expect((await run.childOn(run.parent))?.status).toBe(Running);

      await processOf(run.healthy);
      await pass(clock, 120);
      expect(await run.rootOn(run.healthy)).toBe(Answered);
      expect(lost.ran).toEqual(["book", "long", "long", "done", "after"]);
      for (const end of ends) end();
    },
  );

  givesUp(
    "nobody takes it: the handler of a failed child does, once it is undone",
    async ({ apps, clock, leases }) => {
      const run = await atWork({ apps, clock, leases }, TellingStart);
      run.lose();
      await pass(clock, 60);

      expect(await run.call).toMatchObject({ finish: { name: "given-up-workflow-finish" } });
      expect(lost.ran).toEqual(["book", "long", "unbook"]);
    },
  );

  givesUp(
    "the deadline that comes before the claim timeout gives it up, undone once",
    async ({ apps, clock, leases }) => {
      const run = await atWork({ apps, clock, leases }, FailingStart, seconds(43));
      // renewed once more, the child's lease ends less than the claim timeout before the deadline
      await pass(clock, 9);
      run.lose();
      await pass(clock, 60);

      expect(await run.call).toMatchObject({
        code: "step.child",
        cause: { code: "limit.deadline" },
      });
      expect(lost.ran).toEqual(["book", "long", "unbook"]);
    },
  );
});

const FIVE_INSTANCES = [{}, { role: ExecutionRole.Api }, {}, {}, {}];

describe.each([
  ["in memory", PatientApplication, {}],
  ["on SQLite", PatientSqliteApplication, { storage: "listed" }],
] as const)("#1897 #1878 a begun child of an Api parent, %s", (_label, patient, stores) => {
  const repeated = testWith(patient, { ...stores, instances: FIVE_INSTANCES });

  repeated(
    "a child that kills every worker ends at maxTakeovers",
    async ({ apps, clock, leases }) => {
      const [first, parent, second, third, healthy] = [
        instance(apps, 0),
        instance(apps, 1),
        instance(apps, 2),
        instance(apps, 3),
        instance(apps, 4),
      ];
      await processOf(first);
      const inParent = await processOf(parent);
      // the first worker hears of the child at its next sweep, 2 s from now
      await pass(clock, 28);
      const queue = parent.resolve(ChildExecutionQueueRepository);
      const saves = vi.spyOn(queue, "saveIfAbsent");
      const call = inParent(() => execute(parent, HandlingStart, ITEM)).catch(
        (error: unknown) => error,
      );
      await until(() => saves.mock.calls.length > 0, "the child is queued");
      const root = saves.mock.calls[0]?.[0]?.rootExecutionId ?? "";
      const child = saves.mock.calls[0]?.[0]?.executionId ?? "";
      const freezeWorker = (worker: TestApp): void => {
        leases.freeze(worker);
        vi.spyOn(
          worker.resolve(ChildExecutionQueueRepository),
          "claimFirstByStatusQueuedOrderByDepthDesc",
        ).mockResolvedValue(undefined);
      };
      const runKillers = async (killers: readonly TestApp[]): Promise<void> => {
        for (const [index, worker] of killers.entries()) {
          if (index > 0) await processOf(worker);
          const expected = index + 1;
          await pass(clock, 5);
          await until(
            () => lost.ran.filter((step) => step === "long").length >= expected,
            `worker ${String(expected)} starts long`,
          );
          freezeWorker(worker);
          if (index < killers.length - 1) await pass(clock, 35);
        }
      };
      // three workers in turn take the child, start the long step, and die
      await runKillers([first, second, third]);
      // after the third death the Api parent's return hits maxTakeovers and holds the tree
      await pass(clock, 45);
      await until(
        async () => (await parent.listHeld({})).items.length > 0,
        "the tree is held at maxTakeovers",
      );
      await processOf(healthy);
      await pass(clock, 45);

      expect((await parent.listHeld({})).items).toMatchObject([
        { executionId: root, reason: HoldReason.TakeoverLimit },
      ]);
      expect(lost.ran).toEqual(["book", "long", "long", "long"]);
      expect(
        (
          await parent
            .resolve(ChildExecutionQueueRepository)
            .findByTenantIdAndExecutionId("default", child)
        )?.status,
      ).toBe(Running);

      expect(await call).toMatchObject({
        status: "paused",
        isHeld: true,
        holdReason: HoldReason.TakeoverLimit,
      });
      lost.isLong = false;
      await parent.liftHold({ executionId: root });
      await pass(clock, 60);
      await until(
        async () =>
          (await parent.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", root))
            ?.status === Answered,
        "the root finishes after liftHold",
      );
      expect((await parent.listHeld({})).items).toEqual([]);
      expect(lost.ran).toEqual(["book", "long", "long", "long", "long", "done", "after"]);
    },
  );
});
