/**
 * #1897: the claim timeout of an `OtherWorker` child that ran before. Its worker was lost, so it is queued again and has its full
 * timeout from then on; when nobody takes it, its parent gives it up and what it paid for is undone once. And a parent that is lost
 * itself in every wait: the execution's deadline ends it.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { ChildExecutionQueueRepository, ExecutionRole } from "../../src/index.js";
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
import { instanceIdOf, leaseTakes } from "./support/lease-takes.js";
import {
  FailingStart,
  HandlingStart,
  LostWorkerApplication,
  LostWorkerSqliteApplication,
  lost,
  PatientApplication,
  PatientSqliteApplication,
  resetLost,
} from "./fixtures/lost-other-worker.workflow.js";

sqliteFilePerTest();
beforeEach(resetLost);
afterEach(() => vi.restoreAllMocks());

const ITEM = { name: "a", delay: 0, outcome: "ok" };
const { Failed, Answered, Running } = ExecutionRecordStatus;
/** In the order the cases start them: the worker, the parent, and a worker that starts later or never. */
const API_PARENT = [{}, { role: ExecutionRole.Api }, {}];
const PLAIN_PARENT = [{}, {}, {}];

async function pass(clock: VirtualClock, count: number): Promise<void> {
  for (let second = 0; second < count; second += 1) {
    await clock.advance(seconds(1));
    await settle();
  }
}

/** The instance goes: what it runs is interrupted within a second and left to another one. */
async function stopped(app: TestApp, clock: VirtualClock): Promise<void> {
  const closing = app.close({ timeout: seconds(1) });
  await pass(clock, 1);
  await closing;
}

/** The root started on `parent`; the rows are read on `reader`. */
async function started(parent: TestApp, reader: TestApp, start: Class, deadline?: Milliseconds) {
  const queue = parent.resolve(ChildExecutionQueueRepository);
  const ids: { readonly root: string; readonly child: string }[] = [];
  const save = queue.saveIfAbsent.bind(queue);
  const saves = vi.spyOn(queue, "saveIfAbsent").mockImplementation((row) => {
    ids.push({ root: row.rootExecutionId, child: row.executionId });
    return save(row);
  });
  const call = execute(parent, start, ITEM, deadline === undefined ? {} : { deadline });
  call.catch(() => undefined);
  await until(() => ids.length > 0, "the child is queued");
  saves.mockRestore();
  const { root = "", child = "" } = ids[0] ?? {};
  const rows = reader.resolve(ChildExecutionQueueRepository);
  const records = reader.resolve(ExecutionRecordRepository);
  return {
    root,
    childStatus: async () => (await rows.findByTenantIdAndExecutionId("default", child))?.status,
    rootStatus: async () => (await records.findByTenantIdAndRunId("default", root))?.status,
  };
}

/** Which of `apps` took the parent over: the instance of the first of `takes` after `seen` of them. */
async function takerOf(
  apps: readonly TestApp[],
  { takes, seen }: { readonly takes: readonly string[]; readonly seen: number },
  clock: VirtualClock,
): Promise<TestApp> {
  for (let look = 0; look < 62 && takes.length === seen; look += 1) await pass(clock, 1);
  const found = apps.find((app) => instanceIdOf(app) === takes[seen]);
  if (found === undefined) throw new Error("no instance took the parent over");
  return found;
}

/** The child works on the first instance started for longer than the claim timeout; `go` and `die` are the ends of that instance. */
async function workerLost(
  { apps, clock, leases }: Pick<WorkflowFixtures, "apps" | "clock" | "leases">,
  start: Class,
) {
  const [worker, parent, third] = [instance(apps, 0), instance(apps, 1), instance(apps, 2)];
  await worker.ready();
  await parent.ready();
  const root = await started(parent, parent, start);
  // real time, no clock: the first child of a process loads the modules that run it, and its timeout must not run meanwhile
  await until(() => lost.ran.includes("long"), "the worker's child works");
  expect(lost.ran).toEqual(["book", "long"]);
  await pass(clock, 10);
  return {
    ...root,
    third,
    lose: {
      closes: () => {
        lost.isLong = false;
        return stopped(worker, clock);
      },
      // its process stands still: it renews nothing, claims nothing, and its step never ends
      dies: () => {
        leases.freeze(worker);
        vi.spyOn(
          worker.resolve(ChildExecutionQueueRepository),
          "claimFirstByStatusQueuedOrderByDepthDesc",
        ).mockResolvedValue(undefined);
        return Promise.resolve();
      },
    },
  };
}

describe.each([
  ["in memory", LostWorkerApplication, {}],
  ["on SQLite", LostWorkerSqliteApplication, { storage: "listed" }],
] as const)(
  "#1897 a child whose worker was lost after a paid step, %s",
  (_store, application, stores) => {
    testWith(application, { ...stores, instances: API_PARENT })(
      "is finished by a worker that takes it within the timeout, from a parent that runs no worker",
      async ({ apps, clock, leases }) => {
        const { third, lose, rootStatus } = await workerLost({ apps, clock, leases }, FailingStart);
        await third.ready();
        await lose.closes();
        await pass(clock, 60);

        await until(async () => (await rootStatus()) === Answered, "the root ends");
        expect(lost.ran.filter((step) => step !== "long")).toEqual(["book", "done", "after"]);
      },
    );

    testWith(application, { ...stores, instances: PLAIN_PARENT }).for([
      ["closes", "fails with it", FailingStart, Failed],
      ["closes", "handles it", HandlingStart, Answered],
      ["dies", "fails with it", FailingStart, Failed],
      ["dies", "handles it", HandlingStart, Answered],
    ] as const)(
      "is given up when its worker %s and nobody takes it; a parent that %s has the paid step undone once",
      async ([way, , start, end], { apps, clock, leases }) => {
        const { lose, rootStatus, childStatus } = await workerLost({ apps, clock, leases }, start);
        await lose[way]();
        await pass(clock, 100);

        await until(async () => (await rootStatus()) !== Running, "the root ends");
        expect(await rootStatus()).toBe(end);
        expect(await childStatus()).toBeUndefined();
        expect(lost.ran).toEqual(["book", "long", "unbook"]);
      },
    );
  },
);

describe.each([
  ["in memory", PatientApplication, {}],
  ["on SQLite", PatientSqliteApplication, { storage: "listed" }],
] as const)("#1897 a parent that is lost in every wait, %s", (_store, application, stores) => {
  const test = testWith(application, { ...stores, instances: 3 });

  test("two takeovers, no wait as long as the claim timeout: the deadline ends it", async ({
    apps,
    clock,
  }) => {
    const failed = vi.spyOn(ExecutionObserverManager.prototype, "onExecutionError");
    for (const app of apps) {
      await app.ready();
      vi.spyOn(
        app.resolve(ChildExecutionQueueRepository),
        "claimFirstByStatusQueuedOrderByDepthDesc",
      ).mockResolvedValue(undefined);
    }
    const first = instance(apps, 0);
    let rest = apps.slice(1);
    const { root } = await started(first, first, FailingStart, seconds(75));
    const takes = leaseTakes(first, () => root);
    await pass(clock, 3);
    await stopped(first, clock);
    const second = await takerOf(rest, { takes, seen: 0 }, clock);
    await pass(clock, 3);
    expect(failed).not.toHaveBeenCalled();
    await stopped(second, clock);
    rest = rest.filter((app) => app !== second);
    await takerOf(rest, { takes, seen: 1 }, clock);
    expect(failed).not.toHaveBeenCalled();

    // the third wait has begun, and is far from its own timeout: the deadline ends it
    await pass(clock, 20);
    await until(() => failed.mock.calls.length > 0, "the root ends");
    expect(failed.mock.calls.map(([{ error }]) => error)).toMatchObject([
      { code: "limit.deadline" },
    ]);
    expect(lost.ran).toEqual([]);
  });
});
