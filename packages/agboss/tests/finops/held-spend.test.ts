/**
 * #1872, #1763: a step that paid and then met a hold runs again once the hold is lifted. Both times are paid, and the
 * ledger, the history, the turn and the output each count both, once.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { TestConcurrency, testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import {
  HeldBranchStart,
  HeldChildStart,
  HeldChildUndoStart,
  HeldSpendApplication,
  HeldStepStart,
  HeldUndoStart,
  payments,
} from "./fixtures/held-spend.workflow.js";
import { everywhere, keptTotals, lastSaved } from "./fixtures/kept-totals.js";

const test = testWith(HeldSpendApplication, { concurrency: TestConcurrency.Real });
const THREAD = "t-1872-held";

beforeEach(() => {
  payments.made = [];
  payments.isHeld = true;
  payments.beside = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
});

const lastStatus = (): ExecutionHistoryStatus | undefined => lastSaved()?.status;

/** The totals of the kept stores, and what the finished root's output says it cost. */
function watchedTotals() {
  const kept = keptTotals(THREAD);
  const ended = vi.spyOn(ExecutionObserverManager.prototype, "onExecutionEnd");
  return async (app: TestApp) => {
    const root = ended.mock.calls.filter(([event]) => event.parentExecutionId === undefined);
    return { ...(await kept(app)), output: root.at(-1)?.[0].spend.totalUsd };
  };
}

/** How often each step paid. */
const paidBy = (name: string): number => payments.made.filter((made) => made === name).length;

async function heldThenLifted(
  app: TestApp,
  clock: VirtualClock,
  start: Parameters<typeof execute>[1],
  end: ExecutionHistoryStatus,
): Promise<void> {
  const held = await execute(app, start, { text: "go" }, { threadId: THREAD });
  expect(held).toMatchObject({ isHeld: true });
  payments.isHeld = false;
  await app.liftHold({ executionId: held.executionId });
  await until(async () => {
    await clock.advance(SWEEP_EVERY);
    return lastStatus() === end;
  }, "the end of the execution");
}

describe("#1872: a held step paid; the hold is lifted and the execution finishes", () => {
  test("a step of the main path", async ({ app, clock }) => {
    const totals = watchedTotals();

    await heldThenLifted(app, clock, HeldStepStart, ExecutionHistoryStatus.Finished);

    expect(payments.made).toEqual(["held", "held"]);
    expect(await totals(app)).toEqual({ ...everywhere(2), output: 2 });
  });

  for (const [name, start] of [
    ["a branch beside one that ended", HeldBranchStart],
    ["a child's branch beside one that ended", HeldChildStart],
  ] as const)
    test(name, async ({ app, clock }) => {
      const totals = watchedTotals();
      payments.beside = () => until(() => paidBy("plain") > 0, "the other branch at work");

      await heldThenLifted(app, clock, start, ExecutionHistoryStatus.Finished);

      expect(paidBy("held")).toBe(2);
      expect(await totals(app)).toEqual({
        ...everywhere(payments.made.length),
        output: payments.made.length,
      });
    });
});

describe("#1872: a step failed for good, and its undo met a hold after another undo paid", () => {
  for (const [name, start] of [
    ["the root's undo", HeldUndoStart],
    ["a child's undo", HeldChildUndoStart],
  ] as const)
    test(`${name}: every payment is in the ledger, the steps' in the records too`, async ({
      app,
      clock,
    }) => {
      const totals = keptTotals(THREAD);

      await heldThenLifted(app, clock, start, ExecutionHistoryStatus.Failed);

      expect(payments.made).toEqual([
        "reserve",
        "reserve",
        "decline",
        "release-second",
        "release-first",
        "release-first",
      ]);
      expect(await totals(app)).toEqual({ ledger: 6, history: 3, turn: 3 });
    });
});
