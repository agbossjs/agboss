/**
 * #1897: an `OtherWorker` child that had begun, lost its worker and is given up by its parent. It ends like every failed child: closed
 * under its own lease, undone once, whatever is lost on the way, and only then is its failure the parent's to handle. One that was
 * lost while it paid is held for a person, and a worker that was only slow does nothing more.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { ChildExecutionQueueRepository, ExecutionRole } from "../../src/index.js";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
} from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith, type WorkflowFixtures } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import { childUnwindingKeyOf } from "../../src/flow/runtime/compensation/unwinding-marks.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  ChargedStart,
  FailingStart,
  HandlingStart,
  LostWorkerApplication,
  LostWorkerSqliteApplication,
  lost,
  resetLost,
  TellingStart,
} from "./fixtures/lost-other-worker.workflow.js";
import { remoteEffects, resetRemoteEffects } from "./fixtures/remote-effects.workflow.js";

sqliteFilePerTest();
beforeEach(() => {
  resetLost();
  resetRemoteEffects();
});
afterEach(() => vi.restoreAllMocks());

const { Answered, Failed } = ExecutionRecordStatus;
const THREAD = "t-given-up";
const ITEM = { name: "a", delay: 0, outcome: "ok" };
type World = Pick<WorkflowFixtures, "apps" | "clock" | "leases">;

async function pass(clock: VirtualClock, count: number): Promise<void> {
  for (let second = 0; second < count; second += 1) {
    await clock.advance(seconds(1));
    await settle();
  }
}

/** The instance claims no child from now on. */
const claimsNothing = (app: TestApp): void => {
  vi.spyOn(
    app.resolve(ChildExecutionQueueRepository),
    "claimFirstByStatusQueuedOrderByDepthDesc",
  ).mockResolvedValue(undefined);
};

/** The instance goes: what it runs is interrupted within a second and left to another one. */
async function stopped(app: TestApp, clock: VirtualClock): Promise<void> {
  const closing = app.close({ timeout: seconds(1) });
  await pass(clock, 1);
  await closing;
}

/** The root on the second instance, its child at work on the first; no other instance claims it. */
async function atWork(
  { apps }: World,
  start: Class,
  isAtWork: () => boolean,
  deadline?: Milliseconds,
) {
  const [worker, parent] = [instance(apps, 0), instance(apps, 1)];
  await worker.ready();
  await parent.ready();
  const saves = vi.spyOn(parent.resolve(ChildExecutionQueueRepository), "saveIfAbsent");
  const options = { threadId: THREAD, ...(deadline === undefined ? {} : { deadline }) };
  const call = execute(parent, start, ITEM, options).catch((error: unknown) => error);
  await until(isAtWork, "the worker's child works");
  const root = saves.mock.calls[0]?.[0].rootExecutionId ?? "";
  /** What the root's record says, as `app` reads it. */
  const statusOn = async (app: TestApp) =>
    (await app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", root))?.status;
  return { worker, parent, call, statusOn };
}
const worksLong = (): boolean => lost.ran.includes("long");

/** The worker stands still past its lease: its child is queued again, and given up 5 s later. */
async function slowUntilGivenUp({ clock, leases }: World, worker: TestApp): Promise<void> {
  leases.freeze(worker);
  claimsNothing(worker);
  await pass(clock, 60);
}

/** As above, but only until `isReached`: an undo that is stuck for longer than its own timeout would fail while its parent lives. */
async function slowUntil(
  { clock, leases }: World,
  worker: TestApp,
  isReached: () => boolean,
): Promise<void> {
  leases.freeze(worker);
  claimsNothing(worker);
  for (let second = 0; second < 60 && !isReached(); second += 1) await pass(clock, 1);
}

/** The worker comes back and its step ends: whatever it still wants to do, it does now. */
async function backAgain({ clock, leases }: World, worker: TestApp): Promise<void> {
  leases.thaw(worker);
  await pass(clock, 40);
}

describe.each([
  ["in memory", LostWorkerApplication, {}],
  ["on SQLite", LostWorkerSqliteApplication, { storage: "listed" }],
] as const)("#1897 a child given up after it had begun, %s", (_store, application, stores) => {
  const test = testWith(application, { ...stores, instances: 2 });
  const three = testWith(application, { ...stores, instances: 3 });
  const parents = [
    ["runs a worker itself", {}],
    ["only takes calls", { role: ExecutionRole.Api }],
  ] as const;

  test("a worker that was only slow takes no further step and undoes nothing beside its parent", async ({
    apps,
    clock,
    leases,
  }) => {
    lost.isDeaf = true;
    const { worker, parent, call, statusOn } = await atWork(
      { apps, clock, leases },
      HandlingStart,
      worksLong,
    );
    await slowUntilGivenUp({ apps, clock, leases }, worker);
    await call;
    expect(lost.ran).toEqual(["book", "long", "unbook"]);
    expect(await statusOn(parent)).toBe(Answered);

    lost.finishLong();
    await backAgain({ apps, clock, leases }, worker);
    expect(lost.ran).toEqual(["book", "long", "unbook", "done"]);
    expect(lost.undoKeys).toHaveLength(1);
    expect(await statusOn(parent)).toBe(Answered);
  });

  test("lost while it paid: named and held, the parent's handler does not go on, and a late payment moves nothing", async ({
    apps,
    clock,
    leases,
  }) => {
    const isPaying = (): boolean => remoteEffects.payments.length === 1;
    const { worker, parent, statusOn } = await atWork(
      { apps, clock, leases },
      ChargedStart,
      isPaying,
    );
    await slowUntilGivenUp({ apps, clock, leases }, worker);
    const named = async () =>
      (await parent.listHeld({ threadId: THREAD })).items.flatMap(({ unknownEffects = [] }) =>
        unknownEffects.map((effect) => effect.name),
      );
    expect(await named()).toEqual(["pay-action"]);
    const held = await statusOn(parent);
    expect([Answered, Failed]).not.toContain(held);

    remoteEffects.payments[0]?.pay();
    await backAgain({ apps, clock, leases }, worker);
    expect(await named()).toEqual(["pay-action"]);
    expect(remoteEffects.payments).toHaveLength(1);
    expect(remoteEffects.refunds).toEqual([]);
    expect(await statusOn(parent)).toBe(held);
  });

  test("its undo fails: the parent's handler does not take that", async ({
    apps,
    clock,
    leases,
  }) => {
    const { worker, parent, call, statusOn } = await atWork(
      { apps, clock, leases },
      HandlingStart,
      worksLong,
    );
    lost.isUndoRefused = true;
    await slowUntilGivenUp({ apps, clock, leases }, worker);

    expect(await call).toMatchObject({ code: "execution.compensation-failed" });
    expect(await statusOn(parent)).toBe(Failed);
  });

  three.for([["before the undo is marked"], ["in the middle of the undo"]] as const)(
    "its parent is lost too, %s: the next one ends in one undo, then handles the failure",
    async ([when], { apps, clock, leases }) => {
      const world = { apps, clock, leases };
      const { worker, parent, statusOn } = await atWork(world, HandlingStart, worksLong);
      const next = instance(apps, 2);
      await next.ready();
      claimsNothing(parent);
      claimsNothing(next);
      const trees = parent.resolve(ExecutionTreeRepository);
      const save = trees.saveIfAbsentInTree.bind(trees);
      let isMarkReached = false;
      vi.spyOn(trees, "saveIfAbsentInTree").mockImplementation((tree, key, value) => {
        const isMark = key.startsWith(childUnwindingKeyOf(""));
        if (!isMark) return save(tree, key, value);
        isMarkReached = true;
        return when === "before the undo is marked"
          ? new Promise((_resolve, reject) => {
              lost.stuckEnds.push(() => {
                reject(new Error("the process is gone"));
              });
            })
          : save(tree, key, value);
      });
      lost.isUndoStuck = true;
      const undos = when === "in the middle of the undo" ? 1 : 0;
      await slowUntil(world, worker, () => isMarkReached && lost.undoKeys.length === undos);
      expect(isMarkReached).toBe(true);
      expect(lost.undoKeys).toHaveLength(undos);

      lost.isUndoStuck = false;
      leases.freeze(parent);
      await pass(clock, 90);
      expect(lost.ran).toEqual(["book", "long", "unbook"]);
      // begun again by the next one, under the key it had: one undo for whoever takes the key
      expect(lost.undoKeys).toHaveLength(undos + 1);
      expect(new Set(lost.undoKeys).size).toBe(1);
      expect(await statusOn(next)).toBe(Answered);
      for (const end of lost.stuckEnds) end();
    },
  );

  three(
    "a worker that claims it once its undo is marked runs nothing of it",
    async ({ apps, clock, leases }) => {
      const world = { apps, clock, leases };
      const { worker, parent, statusOn } = await atWork(world, HandlingStart, worksLong);
      const next = instance(apps, 2);
      await next.ready();
      const queue = next.resolve(ChildExecutionQueueRepository);
      const claim = queue.claimFirstByStatusQueuedOrderByDepthDesc.bind(queue);
      claimsNothing(parent);
      claimsNothing(next);
      const trees = parent.resolve(ExecutionTreeRepository);
      const save = trees.saveIfAbsentInTree.bind(trees);
      let isMarked = false;
      // the parent's process is gone right after the mark is written: the child is not closed
      vi.spyOn(trees, "saveIfAbsentInTree").mockImplementation(async (tree, key, value) => {
        const isSaved = await save(tree, key, value);
        if (!key.startsWith(childUnwindingKeyOf(""))) return isSaved;
        isMarked = true;
        return new Promise((_resolve, reject) => {
          lost.stuckEnds.push(() => {
            reject(new Error("the process is gone"));
          });
        });
      });
      await slowUntil(world, worker, () => isMarked);
      expect(isMarked).toBe(true);
      leases.freeze(parent);

      lost.isLong = false;
      const claims = vi
        .spyOn(queue, "claimFirstByStatusQueuedOrderByDepthDesc")
        .mockImplementation(claim);
      await pass(clock, 90);
      const claimed = await Promise.all(claims.mock.results.map(({ value }) => value as unknown));
      expect(claimed.filter((row) => row !== undefined)).toHaveLength(1);
      expect(lost.ran).toEqual(["book", "long", "unbook"]);
      expect(await statusOn(next)).toBe(Answered);
      for (const end of lost.stuckEnds) end();
    },
  );

  test("the deadline that comes first gives it up, undone once", async ({
    apps,
    clock,
    leases,
  }) => {
    const failed = vi.spyOn(ExecutionObserverManager.prototype, "onExecutionError");
    const world = { apps, clock, leases };
    const { worker, call } = await atWork(world, FailingStart, worksLong, seconds(4));
    await stopped(worker, clock);
    await pass(clock, 6);

    expect(await call).toMatchObject({ code: "step.child", cause: { code: "limit.deadline" } });
    expect(lost.ran).toEqual(["book", "long", "unbook"]);
    // the child's own end is told, with what was undone of it, then the root's
    expect(failed.mock.calls.map(([event]) => event.workflow.name)).toEqual([
      "seat-workflow",
      "failing-workflow",
    ]);
    expect(failed.mock.calls[0]?.[0].compensations).toHaveLength(1);
  });

  test("the handler of a failed child takes it, not the one of a child that never ran", async ({
    apps,
    clock,
    leases,
  }) => {
    const { worker, call } = await atWork({ apps, clock, leases }, TellingStart, worksLong);
    await stopped(worker, clock);
    await pass(clock, 10);

    expect(await call).toMatchObject({
      finish: { name: "given-up-workflow-finish" },
    });
    expect(lost.ran).toEqual(["book", "long", "unbook"]);
  });

  describe.each(parents)("its parent %s", (_role, role) => {
    const roles = testWith(application, { ...stores, instances: [{}, role] });

    roles(
      "a child no worker ever ran is the other handler's, as before",
      async ({ apps, clock }) => {
        const [worker, parent] = [instance(apps, 0), instance(apps, 1)];
        await worker.ready();
        claimsNothing(worker);
        await parent.ready();
        const call = execute(parent, TellingStart, ITEM, { threadId: THREAD });
        await pass(clock, 10);

        expect(await call).toMatchObject({
          finish: { name: "never-ran-workflow-finish" },
        });
        expect(lost.ran).toEqual([]);
      },
    );
  });
});
