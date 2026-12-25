/**
 * #1872: what the steps of an execution paid before it was cancelled, and what a step that threw a value that is no
 * object paid, is in the ledger — and in the history, in the turn's cost and in the caller's output too.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionStatus } from "../../src/index.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import {
  CancelledSpendApplication,
  FailedUndoChildStart,
  PaidBranchesStart,
  PaidChildStart,
  PaidWorkStart,
  ThrownTextChildStart,
  ThrownTextStart,
  working,
} from "./fixtures/cancelled-spend.workflow.js";
import { everywhere, keptTotals, lastSaved } from "./fixtures/kept-totals.js";

const test = testWith(CancelledSpendApplication, { concurrency: TestConcurrency.Real });
const THREAD = "t-1872";

beforeEach(() => {
  working.steps = 0;
  working.ends = false;
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("#1872: an execution cancelled while its steps work", () => {
  for (const [name, start, steps] of [
    ["a step of the main path", PaidWorkStart, 1],
    ["the two branches of a launch", PaidBranchesStart, 2],
    ["the two branches of a child's launch", PaidChildStart, 2],
  ] as const)
    test(`${name}: what it paid is counted once everywhere`, async ({ app }) => {
      const totals = keptTotals(THREAD);
      const run = execute(app, start, { text: "go" }, { threadId: THREAD });
      // both at work together: a sequential launch would never reach the second
      await until(() => working.steps === steps, "every step at work");

      await app.cancel(THREAD);
      const output = await run;

      expect(output.status).toBe(ExecutionStatus.Cancelled);
      expect(await totals(app)).toEqual(everywhere(steps));
      expect(output.spend.totalUsd).toBe(steps);
    });
});

describe("#1872: a child of a child whose undo failed", () => {
  test("what it paid is counted once everywhere, in the middle child's record too", async ({
    app,
  }) => {
    const totals = keptTotals(THREAD);

    await expect(
      execute(app, FailedUndoChildStart, { text: "go" }, { threadId: THREAD }),
    ).rejects.toBeInstanceOf(ExecutionError.CompensationFailed);

    expect(await totals(app)).toEqual(everywhere(1));
    const steps = lastSaved()?.steps ?? [];
    expect(steps.map(({ spend }) => spend.totalUsd)).toContain(1);
  });
});

describe("#1872: a step that paid and threw a text", () => {
  for (const [name, start] of [
    ["in the root", ThrownTextStart],
    ["in a child", ThrownTextChildStart],
  ] as const)
    test(`${name}: what it paid is counted once everywhere`, async ({ app }) => {
      const totals = keptTotals(THREAD);

      await expect(execute(app, start, { text: "go" }, { threadId: THREAD })).rejects.toThrow();

      expect(await totals(app)).toEqual(everywhere(1));
    });
});
