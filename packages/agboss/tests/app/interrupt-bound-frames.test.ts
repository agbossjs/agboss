/**
 * #1341b: the `onInterrupted` cleanups of an undo action and of a join's branch are bounded by
 * `executionLimits.shutdownTimeout` and their failures told, like any step's.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { testWith } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import {
  BranchWaitStart,
  HeldThingStart,
  UndoCleanupApplication,
  undoSeen,
} from "./fixtures/undo-cleanup.workflow.js";

const test = testWith(UndoCleanupApplication);
const THREAD = "t-bound-frames";

beforeEach(() => {
  undoSeen.log.length = 0;
  undoSeen.errors.length = 0;
  undoSeen.isThrowing = false;
});

const has = (line: string): boolean => undoSeen.log.some((each) => each.startsWith(line));

async function liveUntil(clock: VirtualClock, isMet: () => boolean, what: string): Promise<void> {
  await until(async () => {
    if (!isMet()) await clock.advance(seconds(1));
    return isMet();
  }, what);
}

describe("#1341b: the cleanups of an undo", () => {
  for (const isThrowing of [false, true]) {
    test(`a timed out undo whose cleanup ${isThrowing ? "throws" : "never returns"} ends, and the failure is told`, async ({
      app,
      clock,
    }) => {
      undoSeen.isThrowing = isThrowing;
      await app.ready();
      let outcome: unknown;
      const call = execute(app, HeldThingStart, { id: "a" }, { threadId: THREAD }).then(
        (output) => (outcome = output.status),
        (error: unknown) => (outcome = error),
      );
      await until(() => has("step:begun"), "the step");
      await app.cancel(THREAD);
      await liveUntil(clock, () => outcome !== undefined, "the run's end");
      await call;

      expect(has("undo:cleanup:timed-out")).toBe(true);
      expect(undoSeen.errors.some((line) => line.startsWith("timed-out:"))).toBe(true);
    });
  }
});

describe("#1341b: the cleanups of a branch", () => {
  test("one that never returns holds the run to the bound and no longer, and is told", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const call = execute(app, BranchWaitStart, { id: "a" }, { threadId: THREAD });
    await until(() => has("branch:begun"), "the branch");
    await app.cancel(THREAD);
    let isSettled = false;
    void call.finally(() => (isSettled = true)).catch(() => undefined);
    await liveUntil(clock, () => isSettled, "the run's end");

    await expect(call).resolves.toMatchObject({ status: ExecutionStatus.Cancelled });
    expect(undoSeen.errors.some((line) => line.startsWith("cancelled:"))).toBe(true);
  });
});
