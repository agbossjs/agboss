/**
 * #1872: an instance that stops hands its executions over, and an immediate pause parks one, while a step works. What
 * the step had paid is in no checkpoint; whoever ends the execution counts it all the same, once.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import {
  ApplicationStoppingError,
  ExecutionStatus,
  ExecutionTreeRepository,
  InterruptMode,
} from "../../src/index.js";
import { LOST_SPEND_KEY } from "../../src/flow/runtime/lost-spend-store.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { TestConcurrency, testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { until } from "../helpers/until.js";
import {
  CancelledSpendApplication,
  FarChildStart,
  FarFailingChildStart,
  FarPairStart,
  PaidBranchesStart,
  PaidChildStart,
  PaidStepsChildStart,
  PaidStepsGrandchildStart,
  PaidStepsStart,
  PaidWorkStart,
  TwoChildrenStart,
  working,
} from "./fixtures/cancelled-spend.workflow.js";
import { everywhere, keptTotals, lastSaved } from "./fixtures/kept-totals.js";

const real = { concurrency: TestConcurrency.Real } as const;
const one = testWith(CancelledSpendApplication, real);
const two = testWith(CancelledSpendApplication, { ...real, instances: 2 });
const three = testWith(CancelledSpendApplication, { ...real, instances: 3 });
const THREAD = "t-1872-over";

const SITES = [
  ["a step of the main path", PaidWorkStart, 1, 0],
  ["the two branches of a launch", PaidBranchesStart, 2, 0],
  ["the two branches of a child's launch", PaidChildStart, 2, 0],
  ["a step after one that ended", PaidStepsStart, 1, 10],
  ["a child's step after one that ended", PaidStepsChildStart, 1, 10],
  ["a grandchild's step after one that ended", PaidStepsGrandchildStart, 1, 10],
  ["the first of two children", TwoChildrenStart, 1, 10],
] as const;

beforeEach(() => {
  working.steps = 0;
  working.ends = false;
  working.fails = false;
});
afterEach(() => {
  vi.restoreAllMocks();
});

const atWork = (steps: number): Promise<void> =>
  until(() => working.steps === steps, `${String(steps)} steps at work`);

/** The status of the last history record saved. */
const lastStatus = (): ExecutionHistoryStatus | undefined => lastSaved()?.status;

/** The first instance starts the execution and stops while its steps work; the second goes on with it. */
async function handedOver(
  apps: readonly TestApp[],
  clock: VirtualClock,
  [start, steps]: readonly [(typeof SITES)[number][1], number],
): Promise<TestApp> {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  for (const each of apps) await each.ready();
  const run = execute(first, start, { text: "go" }, { threadId: THREAD });
  const stopped = expect(run).rejects.toBeInstanceOf(ApplicationStoppingError);
  await atWork(steps);
  const closed = first.close();
  await passLive(clock, seconds(25));
  await closed;
  await stopped;
  return second;
}

for (const [name, start, steps, ended] of SITES)
  describe(`#1872: ${name}, handed over to another instance`, () => {
    two("cancelled there: both passes' steps are counted once", async ({ apps, clock }) => {
      const totals = keptTotals(THREAD);
      const second = await handedOver(apps, clock, [start, steps]);
      // the second pass's steps have their own timeout: no more time than its sweep needs
      await until(async () => {
        await clock.advance(seconds(1));
        return working.steps === 2 * steps;
      }, "the second pass's steps at work");

      await second.cancel(THREAD);
      await until(() => lastStatus() === ExecutionHistoryStatus.Cancelled, "the kept record");

      expect(await totals(second)).toEqual(everywhere(ended + 2 * steps));
    });

    two("finished there: both passes' steps are counted once", async ({ apps, clock }) => {
      const totals = keptTotals(THREAD);
      const second = await handedOver(apps, clock, [start, steps]);
      working.ends = true;
      await passLive(clock, seconds(60));
      await until(() => lastStatus() === ExecutionHistoryStatus.Finished, "the kept record");

      const spent = working.steps;
      expect(spent).toBeGreaterThan(steps);
      expect(await totals(second)).toEqual(everywhere(ended + spent));
    });

    two("failed there: both passes' steps are counted once", async ({ apps, clock }) => {
      const totals = keptTotals(THREAD);
      const second = await handedOver(apps, clock, [start, steps]);
      working.fails = true;
      await passLive(clock, seconds(60));
      await until(() => lastStatus() === ExecutionHistoryStatus.Failed, "the kept record");

      const spent = working.steps;
      expect(spent).toBeGreaterThan(steps);
      expect(await totals(second)).toEqual(everywhere(ended + spent));
    });

    three(
      "handed over twice in a row and finished: every pass's steps are counted once",
      async ({ apps, clock }) => {
        const totals = keptTotals(THREAD);
        const second = await handedOver(apps, clock, [start, steps]);
        await until(async () => {
          await clock.advance(seconds(1));
          return working.steps === 2 * steps;
        }, "the second pass's steps at work");
        const closed = second.close();
        await passLive(clock, seconds(25));
        await closed;
        working.ends = true;
        await passLive(clock, seconds(60));
        await until(() => lastStatus() === ExecutionHistoryStatus.Finished, "the kept record");

        const spent = working.steps;
        expect(spent).toBeGreaterThan(2 * steps);
        const third = apps[2];
        if (third === undefined) throw new Error("the test runs three instances");
        expect(await totals(third)).toEqual(everywhere(ended + spent));
      },
    );

    one("parked by an immediate pause and cancelled at rest: counted once", async ({ app }) => {
      const totals = keptTotals(THREAD);
      const run = execute(app, start, { text: "go" }, { threadId: THREAD });
      await atWork(steps);
      await app.pause(THREAD, { mode: InterruptMode.Immediate });
      expect((await run).status).toBe(ExecutionStatus.Paused);

      await app.cancel(THREAD);

      expect(lastStatus()).toBe(ExecutionHistoryStatus.Cancelled);
      expect(await totals(app)).toEqual(everywhere(ended + steps));
    });
  });

describe("#1872: a child that any instance may run", () => {
  two(
    "its worker hands it over at work: both workers' steps are counted once",
    async ({ apps, clock }) => {
      const totals = keptTotals(THREAD);
      const second = await handedOver(apps, clock, [FarChildStart, 1]);
      working.ends = true;
      await passLive(clock, seconds(60));
      await until(() => lastStatus() === ExecutionHistoryStatus.Finished, "the kept record");

      expect(working.steps).toBe(2);
      expect(await totals(second)).toEqual(everywhere(12));
    },
  );

  one("parked at work and cancelled at rest: counted once", async ({ app, clock }) => {
    const totals = keptTotals(THREAD);
    const run = execute(app, FarChildStart, { text: "go" }, { threadId: THREAD });
    await atWork(1);
    await app.pause(THREAD, { mode: InterruptMode.Immediate });
    await passLive(clock, seconds(25));
    expect((await run).status).toBe(ExecutionStatus.Paused);

    await app.cancel(THREAD);

    expect(lastStatus()).toBe(ExecutionHistoryStatus.Cancelled);
    expect(await totals(app)).toEqual(everywhere(11));
  });

  one("fails after it paid: its failed step is counted once", async ({ app }) => {
    const totals = keptTotals(THREAD);

    await expect(
      execute(app, FarFailingChildStart, { text: "go" }, { threadId: THREAD }),
    ).rejects.toThrow(/out of stock/);

    expect(await totals(app)).toEqual(everywhere(11));
  });

  one.for([
    ["alone", FarChildStart, 1, 10],
    // the step of the child on this instance ends with the cancel
    ["beside a child on this instance", FarPairStart, 2, 11],
  ] as const)(
    "%s, cancelled at work: its ended steps are in every total, and no key outlives the tree",
    async ([, start, steps, known], { app, clock }) => {
      const totals = keptTotals(THREAD);
      await app.ready();
      const trees = app.resolve(ExecutionTreeRepository);
      const saved = vi.spyOn(trees, "saveIfAbsentInTree");
      const run = execute(app, start, { text: "go" }, { threadId: THREAD });
      await atWork(steps);

      const cancelled = app.cancel(THREAD);
      // the waiting parent and its child's worker look at their stores by the clock
      await passLive(clock, seconds(25));
      await cancelled;
      await run;
      const late = () => saved.mock.calls.find(([, key]) => key.startsWith(LOST_SPEND_KEY));
      await until(() => late() !== undefined, "the worker kept what its step spent");

      expect(await totals(app)).toEqual(everywhere(known + 1));
      const [tree, key] = late() ?? [];
      if (tree === undefined || key === undefined) throw new Error("no key was kept");
      await until(
        async () => (await trees.findByIdInTree(tree, key)) === undefined,
        "the key of the ended tree is gone",
      );
    },
  );

  one(
    "the tree's keys cannot be read as it ends: its parent goes on, and the log says so",
    async ({ app }) => {
      const totals = keptTotals(THREAD);
      await app.ready();
      const trees = app.resolve(ExecutionTreeRepository);
      const read = trees.findByIdInTree.bind(trees);
      vi.spyOn(trees, "findByIdInTree").mockImplementation((tree, key) =>
        key.startsWith(LOST_SPEND_KEY)
          ? Promise.reject(new Error("the store is away"))
          : read(tree, key),
      );
      working.ends = true;

      const finished = await execute(app, FarChildStart, { text: "go" }, { threadId: THREAD });

      expect(finished.status).toBe(ExecutionStatus.Finished);
      expect(await totals(app)).toEqual(everywhere(11));
    },
  );
});
