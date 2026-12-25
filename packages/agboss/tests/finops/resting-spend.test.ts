/**
 * #1872: an execution rests at an approval. What it spent so far is not all in its root's state — an agent keeps it in
 * its loop, a child in a checkpoint of its own — and is counted all the same, once, however the execution ends.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionStatus, ExecutionTreeRepository } from "../../src/index.js";
import { callTool, replyWith, TestConcurrency, testWith } from "../../src/testing/index.js";
import type { WorkflowFixtures } from "../../src/testing/test-with.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { WorkflowFinishTextDto } from "../../src/dto/index.js";
import { LOST_SPEND_KEY } from "../../src/flow/runtime/lost-spend-store.js";
import { seconds } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { logged, resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import {
  CashierAgent,
  charging,
  ChargeTool,
  QuoteTool,
  RestingBranchStart,
  RestingChildStart,
  RestingFarChildStart,
  RestingGrandchildStart,
  RestingSpendApplication,
  RestingStart,
} from "./fixtures/resting-spend.workflow.js";
import { everywhere, keptTotals } from "./fixtures/kept-totals.js";

const test = testWith(RestingSpendApplication, { concurrency: TestConcurrency.Real });
const THREAD = "t-1872-rest";

const SITES = [
  ["a step of the main path", RestingStart, 11],
  ["a child's step", RestingChildStart, 11],
  ["a grandchild's step", RestingGrandchildStart, 21],
  ["a step of a child on any instance", RestingFarChildStart, 11],
  ["a branch beside one that ended", RestingBranchStart, 11],
] as const;

beforeEach(() => {
  charging.calls = 0;
  charging.ends = true;
  resetLogged();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** The execution at rest at the approval of its charge. */
const rested = async (
  app: TestApp,
  mockModel: WorkflowFixtures["mockModel"],
  start: (typeof SITES)[number][1],
) => {
  mockModel(CashierAgent)
    .thenReturn(callTool(QuoteTool, { text: "a quote" }))
    .thenReturn(callTool(ChargeTool, { text: "10 USD" }));
  const paused = await execute(app, start, { text: "charge" }, { threadId: THREAD });
  expect(paused.status).toBe(ExecutionStatus.Paused);
  return paused;
};

describe("#1872: the tree's keys cannot be read", () => {
  test("the execution finishes with what its state holds, and the log says so", async ({
    app,
    mockModel,
  }) => {
    const totals = keptTotals(THREAD);
    const paused = await rested(app, mockModel, RestingStart);
    mockModel(CashierAgent).thenReturn(replyWith(WorkflowFinishTextDto, { text: "charged" }));
    const trees = app.resolve(ExecutionTreeRepository);
    const read = trees.findByIdInTree.bind(trees);
    vi.spyOn(trees, "findByIdInTree").mockImplementation((tree, key) =>
      charging.calls > 0 && key.startsWith(LOST_SPEND_KEY)
        ? Promise.reject(new Error("the store is away"))
        : read(tree, key),
    );
    const answered = app.resume(answerOf(paused, { approved: true }));

    expect((await answered).status).toBe(ExecutionStatus.Finished);
    expect(await totals(app)).toEqual(everywhere(12));
    expect(logged.filter(({ code }) => code === "cost.lost-spend-unread")).not.toEqual([]);
  });
});

for (const [name, start, spent] of SITES)
  describe(`#1872: ${name}, waiting for an approval`, () => {
    test("at rest: its kept record and its output show all of it", async ({ app, mockModel }) => {
      const totals = keptTotals(THREAD);

      const paused = await rested(app, mockModel, start);

      expect(await totals(app)).toEqual(everywhere(spent));
      expect(paused.spend.totalUsd).toBe(spent);
    });

    test("cancelled at rest", async ({ app, mockModel }) => {
      const totals = keptTotals(THREAD);
      await rested(app, mockModel, start);

      await app.cancel(THREAD);

      expect(await totals(app)).toEqual(everywhere(spent));
    });

    test("answered and finished", async ({ app, mockModel }) => {
      const totals = keptTotals(THREAD);
      const paused = await rested(app, mockModel, start);
      mockModel(CashierAgent).thenReturn(replyWith(WorkflowFinishTextDto, { text: "charged" }));

      const finished = await app.resume(answerOf(paused, { approved: true }));

      expect(finished.status).toBe(ExecutionStatus.Finished);
      expect(await totals(app)).toEqual(everywhere(spent + 1));
    });

    test("answered, and failed after the approved call", async ({ app, mockModel }) => {
      const totals = keptTotals(THREAD);
      const paused = await rested(app, mockModel, start);

      // no reply is left for the agent's next call
      await expect(app.resume(answerOf(paused, { approved: true }))).rejects.toThrow();

      expect(charging.calls).toBe(1);
      expect(await totals(app)).toEqual(everywhere(spent + 1));
    });

    test("answered, and cancelled while the approved call works", async ({
      app,
      clock,
      mockModel,
    }) => {
      const totals = keptTotals(THREAD);
      const paused = await rested(app, mockModel, start);
      charging.ends = false;

      const resumed = app.resume(answerOf(paused, { approved: true }));
      await until(() => charging.calls === 1, "the approved call at work");
      const cancelled = app.cancel(THREAD);
      // the waiting parent and its child's worker look at their stores by the clock
      if (start === RestingFarChildStart) await passLive(clock, seconds(25));
      await cancelled;

      expect((await resumed).spend.totalUsd).toBe(spent + 1);
      expect(await totals(app)).toEqual(everywhere(spent + 1));
    });
  });
