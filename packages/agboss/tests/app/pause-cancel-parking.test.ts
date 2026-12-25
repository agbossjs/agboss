/**
 * #1694 — a cancel whose request lands while the holder of an `Immediate`-paused tree is still
 * parking: its pass has the paused result, its token is under the pause's fence, and it has not yet
 * looked at the tree's cancel. The hold sits at that point (the holder's paused event), so the
 * interleaving is the test's, not the module loader's. The undo of the cancelled tree is never
 * refused by the pause's fence: it runs once, on a lease taken above the fence; nothing is charged.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRecordRepository } from "../../src/index.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { isPause } from "../../src/app/lease-stopped.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  frozenRuns,
  gates,
  letAllGo,
  resetFencedEffect,
} from "./fixtures/fenced-effect.workflow.js";
import {
  armParkingHold,
  behaviour,
  CancelFenceApplication,
  FenceChargeStart,
  FenceWaitStart,
  resetParkingHold,
  resetSeen,
  seen,
} from "./fixtures/cancel-fence.workflow.js";

const test = testWith(CancelFenceApplication);
const pods = testWith(CancelFenceApplication, { instances: 2 });
const THREAD = "t-1694";

async function pair(apps: readonly TestApp[]): Promise<readonly [TestApp, TestApp]> {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  await first.ready();
  await second.ready();
  return [first, second];
}

/** What the tree did: reserved once, charged never, released once, its record cancelled. */
async function expectUndoneOnce(app: TestApp): Promise<void> {
  expect(seen.charged).toEqual([]);
  expect(seen.reserved).toEqual(["order-1"]);
  expect(seen.released).toEqual(["reservation-order-1"]);
  const [record] = await app.resolve(ExecutionRecordRepository).lastTurns("default", THREAD, 1);
  expect(record?.status).toBe("cancelled");
  expect(await app.cancel(THREAD)).toEqual({ cancelled: false, isUndoPending: false });
}

beforeEach(() => {
  resetFencedEffect();
  resetSeen();
  resetParkingHold();
  behaviour.isSwallowing = false;
  behaviour.failWith = undefined;
});
afterEach(() => {
  letAllGo();
  resetParkingHold();
  vi.restoreAllMocks();
});

describe("#1694: a cancel that lands while an Immediate-paused holder is parking", () => {
  test("#1694 mark before the holder's look: the undo runs once above the fence, the tree ends Cancelled", async ({
    app,
  }) => {
    gates.before = 1;
    const call = execute(app, FenceChargeStart, { text: "order-1" }, { threadId: THREAD });
    call.catch(() => undefined);
    await frozenRuns(1);
    const hold = armParkingHold();
    await app.pause(THREAD, { mode: InterruptMode.Immediate });
    letAllGo();
    await hold.isReached;

    // the holder is parking: its pass returned paused, its token is fenced, its look is next
    const cancelled = await app.cancel(THREAD, { reason: "withdrawn" });
    hold.release();
    const outcome = await call;
    await settle();

    expect(cancelled).toEqual({ cancelled: true, isUndoPending: true });
    expect(outcome.status).toBe(ExecutionStatus.Cancelled);
    await expectUndoneOnce(app);
  });

  test("#1694 mark after the park: the parked tree is ended by the cancel itself, its undo once", async ({
    app,
  }) => {
    gates.before = 1;
    const call = execute(app, FenceChargeStart, { text: "order-1" }, { threadId: THREAD });
    call.catch(() => undefined);
    await frozenRuns(1);
    await app.pause(THREAD, { mode: InterruptMode.Immediate });
    letAllGo();
    const outcome = await call;
    expect(outcome).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });

    expect(await app.cancel(THREAD, { reason: "withdrawn" })).toEqual({
      cancelled: true,
      isUndoPending: false,
    });
    await settle();

    await expectUndoneOnce(app);
  });
});

describe("#1694: across instances", () => {
  pods(
    "#1694 a cancel on another instance lands while the holder parks: undone once above the fence",
    async ({ apps }) => {
      const [first, second] = await pair(apps);
      gates.before = 1;
      const call = execute(first, FenceChargeStart, { text: "order-1" }, { threadId: THREAD });
      call.catch(() => undefined);
      await frozenRuns(1);
      const hold = armParkingHold();
      await first.pause(THREAD, { mode: InterruptMode.Immediate });
      letAllGo();
      await hold.isReached;

      expect(await second.cancel(THREAD, { reason: "withdrawn" })).toEqual({
        cancelled: true,
        isUndoPending: true,
      });
      hold.release();
      const outcome = await call;
      await settle();

      expect(outcome.status).toBe(ExecutionStatus.Cancelled);
      await expectUndoneOnce(first);
    },
  );

  pods(
    "#1694 a pause on another instance fences the holder before it is told, then a cancel on the holder's: undone once",
    async ({ apps }) => {
      const [first, second] = await pair(apps);
      gates.before = 1;
      const call = execute(first, FenceChargeStart, { text: "order-1" }, { threadId: THREAD });
      call.catch(() => undefined);
      await frozenRuns(1);
      await second.pause(THREAD, { mode: InterruptMode.Immediate });

      // the holder is not told of the pause before the cancel reaches its run
      const cancelling = first.cancel(THREAD, { reason: "withdrawn" });
      await settle();
      letAllGo();
      const outcome = await call;
      expect(await cancelling).toEqual({ cancelled: true, isUndoPending: true });
      await settle();

      expect([ExecutionStatus.Paused, ExecutionStatus.Cancelled]).toContain(outcome.status);
      await expectUndoneOnce(first);
    },
  );

  pods(
    "#1694 a cancel aborts the run of a holder a pause elsewhere fenced, before it was told: it undoes nothing under its token, the tree is undone once above the fence",
    async ({ apps }) => {
      const [first, second] = await pair(apps);
      const call = execute(first, FenceWaitStart, { text: "order-1" }, { threadId: THREAD });
      call.catch(() => undefined);
      await until(() => seen.waiting.length === 1, "the step waits for its abort");
      await second.pause(THREAD, { mode: InterruptMode.Immediate });

      // the holder's run is aborted by the cancel, not the pause: its undo would run under the fenced token
      expect(await first.cancel(THREAD, { reason: "withdrawn" })).toEqual({
        cancelled: true,
        isUndoPending: true,
      });
      const outcome = await call;
      await settle();

      expect(seen.waiting).toHaveLength(2);
      expect(outcome.status).toBe(ExecutionStatus.Cancelled);
      // the holder deferred its end to its rest: it never told anyone it paused
      expect(seen.pauses).toEqual([]);
      await expectUndoneOnce(first);
    },
  );
});

/** Whether `error`, or an error in its cause chain, is `wanted`. */
function causedBy(error: unknown, wanted: unknown): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause)
    if (current === wanted) return true;
  return false;
}

/** The root record's status on the thread. */
async function lastStatus(app: TestApp): Promise<string | undefined> {
  const [record] = await app.resolve(ExecutionRecordRepository).lastTurns("default", THREAD, 1);
  return record?.status;
}

describe("#1694: a fence the pass's undo cannot read is none (fail open)", () => {
  test("#1694 a business failure while the fence cannot be read: the caller gets its own error, undone once, the record failed", async ({
    app,
  }) => {
    vi.spyOn(InMemoryExecutionLeaseRepository.prototype, "pauseOf")
      .mockResolvedValueOnce({})
      .mockRejectedValue(new Error("store down"));
    const declined = new Error("declined");
    behaviour.failWith = declined;

    const failure = await execute(app, FenceWaitStart, { text: "order-1" }, { threadId: THREAD })
      .then(() => undefined)
      .catch((error: unknown) => error);
    await settle();

    expect(causedBy(failure, declined)).toBe(true);
    expect(failure).not.toBeInstanceOf(ExecutionLeaseLostError);
    expect(isPause(failure)).toBe(false);
    expect(seen.reserved).toEqual(["order-1"]);
    expect(seen.released).toEqual(["reservation-order-1"]);
    expect(seen.charged).toEqual([]);
    expect(await lastStatus(app)).toBe("failed");
  });

  test("#1694 a caller's abort while the fence cannot be read: the call ends cancelled, undone once, nothing charged after it", async ({
    app,
  }) => {
    vi.spyOn(InMemoryExecutionLeaseRepository.prototype, "pauseOf")
      .mockResolvedValueOnce({})
      .mockRejectedValue(new Error("store down"));
    const controller = new AbortController();
    const call = execute(
      app,
      FenceWaitStart,
      { text: "order-1" },
      { threadId: THREAD, signal: controller.signal },
    );
    const settled = call.then(
      (output) => ({ output }),
      (error: unknown) => ({ error }),
    );
    await until(() => seen.waiting.length === 1, "the step waits for its abort");

    controller.abort();
    const ended = await settled;
    await settle();

    const error = "error" in ended ? ended.error : undefined;
    expect(error).not.toBeInstanceOf(ExecutionLeaseLostError);
    expect(isPause(error)).toBe(false);
    if ("output" in ended) expect(ended.output.status).toBe(ExecutionStatus.Cancelled);
    expect(seen.released).toEqual(["reservation-order-1"]);
    expect(seen.charged).toEqual([]);
    expect(await lastStatus(app)).toBe("cancelled");
  });
});
