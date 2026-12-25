/**
 * #1897: how long an `OtherWorker` child waits to be claimed when its parent comes back to it. A tree that runs undisturbed gives the
 * child up at exactly the timeout. After a pause, a hold or a takeover of the parent the child has its full timeout again.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { ApplicationContext, ChildExecutionQueueRepository } from "../../src/index.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
} from "../../src/infrastructure/execution-record.repository.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import {
  OtherWorkerApplication,
  OtherWorkerRootWorkflowStart,
  OtherWorkerSqliteApplication,
  otherLog,
} from "../flow/runtime/fixtures/other-worker.workflow.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { settle } from "./fixtures/fence-takeover.js";

sqliteFilePerTest();
beforeEach(() => {
  otherLog.ranOn = [];
});
afterEach(() => vi.restoreAllMocks());

const THREAD = "t-1897";
const ITEM = { name: "a", delay: 0, outcome: "ok" };

/** `count` seconds of the clock, one by one: the workers look, the holders renew. */
async function pass(clock: VirtualClock, count: number): Promise<void> {
  for (let second = 0; second < count; second += 1) {
    await clock.advance(seconds(1));
    await settle();
  }
}

/** A root whose child is queued and claimed by nobody before `claim`. */
async function queued(apps: readonly TestApp[], deadline?: Milliseconds) {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  const gate = { isShut: true };
  const ids: { readonly root: string; readonly child: string }[] = [];
  for (const app of apps) {
    await app.ready();
    const queue = app.resolve(ChildExecutionQueueRepository);
    const claim = queue.claimFirstByStatusQueuedOrderByDepthDesc.bind(queue);
    vi.spyOn(queue, "claimFirstByStatusQueuedOrderByDepthDesc").mockImplementation((...args) =>
      gate.isShut ? Promise.resolve(undefined) : claim(...args),
    );
    const save = queue.saveIfAbsent.bind(queue);
    vi.spyOn(queue, "saveIfAbsent").mockImplementation((row) => {
      ids.push({ root: row.rootExecutionId, child: row.executionId });
      return save(row);
    });
  }
  const call = execute(first, OtherWorkerRootWorkflowStart, ITEM, {
    threadId: THREAD,
    ...(deadline === undefined ? {} : { deadline }),
  });
  call.catch(() => undefined);
  await until(() => ids.length > 0, "the child is queued");
  await settle();
  const { root = "", child = "" } = ids[0] ?? {};
  return {
    first,
    second,
    call,
    root: { tenantId: "default", rootExecutionId: root },
    claim: () => {
      gate.isShut = false;
      remoteChildSignals.queued();
    },
    childStatus: async () =>
      (
        await second
          .resolve(ChildExecutionQueueRepository)
          .findByTenantIdAndExecutionId("default", child)
      )?.status,
    rootRecord: () =>
      second.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", root),
  };
}

/** The instance goes: its execution is interrupted within a second and left to the other one. */
async function stopped(app: TestApp, clock: VirtualClock): Promise<void> {
  const closing = app.close({ timeout: seconds(1) });
  await pass(clock, 1);
  await closing;
}

const { Queued, Failed, Answered } = ExecutionRecordStatus;

describe.each([
  ["in memory", OtherWorkerApplication, {}],
  ["on SQLite", OtherWorkerSqliteApplication, { storage: "listed" }],
] as const)("#1897 a child nobody claimed, %s", (_store, Application, stores) => {
  const test = testWith(Application, { ...stores, instances: 2 });

  test("is given up at exactly the timeout in a tree that runs undisturbed", async ({
    apps,
    clock,
  }) => {
    const { childStatus } = await queued(apps);
    await pass(clock, 4);
    expect(await childStatus()).toBe(Queued);

    await pass(clock, 1);
    expect(await childStatus()).toBeUndefined();
    await pass(clock, 5);
    expect(otherLog.ranOn).toEqual([]);
  });

  test("has its full timeout after an unpause, and no more", async ({ apps, clock }) => {
    const { first, second, claim, childStatus, rootRecord } = await queued(apps);
    await pass(clock, 3);
    await first.pause(THREAD, { mode: InterruptMode.Immediate });
    await pass(clock, 60);
    expect(await childStatus()).toBe(Queued);

    const unpaused = first.unpause(THREAD);
    unpaused.catch(() => undefined);
    await settle();
    await pass(clock, 4);
    expect(await childStatus()).toBe(Queued);

    claim();
    await pass(clock, 5);
    expect(otherLog.ranOn).toEqual([second.resolve(ApplicationContext).instanceId]);
    expect((await rootRecord())?.status).toBe(Answered);
  });

  test("is given up at the timeout after an unpause when still nobody claims it", async ({
    apps,
    clock,
  }) => {
    const { first, childStatus } = await queued(apps);
    await first.pause(THREAD, { mode: InterruptMode.Immediate });
    await pass(clock, 60);
    const unpaused = first.unpause(THREAD);
    unpaused.catch(() => undefined);
    await settle();
    await pass(clock, 4);
    expect(await childStatus()).toBe(Queued);

    await pass(clock, 1);
    expect(await childStatus()).toBeUndefined();
  });

  test("has its full timeout after a hold is lifted", async ({ apps, clock }) => {
    const { first, second, claim, root, childStatus, rootRecord } = await queued(apps);
    // the pass stops at a pause; the hold is raised beside it, and is what keeps the tree
    await first.pause(THREAD, { mode: InterruptMode.Immediate });
    await pass(clock, 1);
    await second
      .resolve(ExecutionLeaseRepository)
      .raiseFrameworkHold(root, { reason: HoldReason.RestoredValueInvalid });
    await first.unpause(THREAD);
    await pass(clock, 60);
    expect(await childStatus()).toBe(Queued);

    await first.liftHold({ executionId: root.rootExecutionId });
    await settle();
    await pass(clock, 4);
    expect(await childStatus()).toBe(Queued);

    claim();
    await pass(clock, 40);
    expect(otherLog.ranOn).toHaveLength(1);
    expect((await rootRecord())?.status).toBe(Answered);
  });

  test("has its full timeout after another instance took its parent over", async ({
    apps,
    clock,
  }) => {
    const { first, second, claim, childStatus, rootRecord } = await queued(apps);
    await pass(clock, 3);
    await stopped(first, clock);
    // the parent runs on the other instance once that one reads the child's row
    const reads = vi.spyOn(
      second.resolve(ChildExecutionQueueRepository),
      "findByTenantIdAndExecutionId",
    );
    for (let look = 0; look < 62 && reads.mock.calls.length === 0; look += 1) await pass(clock, 1);
    expect(reads).toHaveBeenCalled();
    await pass(clock, 3);
    expect(await childStatus()).toBe(Queued);

    claim();
    await pass(clock, 5);
    expect(otherLog.ranOn).toHaveLength(1);
    expect((await rootRecord())?.status).toBe(Answered);
  });

  test("whose parent's deadline passed before the takeover ends with it, and gets no new wait", async ({
    apps,
    clock,
  }) => {
    const failed = vi.spyOn(ExecutionObserverManager.prototype, "onExecutionError");
    const { first, rootRecord } = await queued(apps, seconds(20));
    await pass(clock, 3);
    await stopped(first, clock);
    await pass(clock, 62);

    expect((await rootRecord())?.status).toBe(Failed);
    // the deadline is what ended it, not the claim timeout
    expect(failed.mock.calls.map(([{ error }]) => error)).toMatchObject([
      { code: "limit.deadline" },
    ]);
    expect(otherLog.ranOn).toEqual([]);
  });
});
