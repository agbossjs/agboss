/**
 * #1694 (Option B) — a plain failure of a holder an `Immediate` pause fenced before it was told. The
 * pause is asked on another instance; the holder's own look at it (`pausedTreeOf`, at its renewals)
 * is held back here, so its step fails with its token under the fence and nothing told — the window
 * a holder is in until its next renewal. Its undo would be refused as the pause: it marks the undo
 * under way, records nothing and announces nothing, and at its rest the tree is ended on a lease
 * taken anew above the fence — undone once, `failed`, the caller rejected with its failure — and the
 * failed step is never run again.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRecordRepository } from "../../src/index.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { isPause } from "../../src/app/lease-stopped.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  frozenRuns,
  gates,
  letAllGo,
  resetFencedEffect,
} from "./fixtures/fenced-effect.workflow.js";
import {
  behaviour,
  CancelFenceApplication,
  FenceWaitStart,
  resetParkingHold,
  resetSeen,
  seen,
} from "./fixtures/cancel-fence.workflow.js";

// the holder's look at its tree's pause finds none: it is not told before its step fails
vi.mock("../../src/app/paused-tree.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/paused-tree.js")>()),
  pausedTreeOf: () => Promise.resolve(undefined),
}));

const test = testWith(CancelFenceApplication, { instances: 2 });
const THREAD = "t-1694-failure";

beforeEach(() => {
  resetFencedEffect();
  resetSeen();
  resetParkingHold();
  behaviour.isSwallowing = false;
  behaviour.failWith = undefined;
});
afterEach(() => {
  letAllGo();
  behaviour.failWith = undefined;
});

async function pair(apps: readonly TestApp[]): Promise<readonly [TestApp, TestApp]> {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  await first.ready();
  await second.ready();
  return [first, second];
}

/** Whether `error`, or an error in its cause chain, is `wanted`. */
function causedBy(error: unknown, wanted: unknown): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause)
    if (current === wanted) return true;
  return false;
}

describe("#1694 (Option B): a plain failure of a holder a pause fenced", () => {
  test("#1694 the failure is ended at rest on a lease above the fence: undone once, failed, the caller gets it, no pause told, nothing run again", async ({
    apps,
  }) => {
    const [first, second] = await pair(apps);
    const declined = new Error("declined");
    behaviour.failWith = declined;
    gates.before = 1;
    const failure = execute(first, FenceWaitStart, { text: "order-1" }, { threadId: THREAD }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await frozenRuns(1);
    // the other instance fences the holder's token; the holder is not told before its step fails
    await second.pause(THREAD, { mode: InterruptMode.Immediate });
    letAllGo();
    const error = await failure;
    await settle();

    expect(causedBy(error, declined)).toBe(true);
    expect(isPause(error)).toBe(false);
    expect(seen.failing).toEqual([declined]);
    expect(seen.reserved).toEqual(["order-1"]);
    expect(seen.released).toEqual(["reservation-order-1"]);
    expect(seen.pauses).toEqual([]);
    const records = first.resolve(ExecutionRecordRepository);
    const [record] = await records.lastTurns("default", THREAD, 1);
    expect(record?.status).toBe("failed");
    // the failed step is never run again: the tree ended, there is nothing to unpause
    await expect(second.unpause(THREAD)).rejects.toThrow();
    await settle();
    expect(seen.failing).toEqual([declined]);
    expect(seen.released).toEqual(["reservation-order-1"]);
  });
});
