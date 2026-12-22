/**
 * #1700 — a step that already failed meets an `Immediate` pause at its own error write. The step's
 * failure is written to the checkpoint (LangGraph's error write) under `LeasedCheckpointSaver`, which
 * renews the tree's lease first; the renewal's look finds the pause and aborts the run with it — after
 * the step had failed. LangChain's stream drops a rejection that comes after its signal's abort, so on
 * main the run rejected with the pause, the tree parked and `app.unpause` ran the failed step again.
 * The failure must survive the pause (#1694, Option B): marked durably (`@agboss/unwinding`), the tree
 * ended `failed` on a lease above the fence, undone once, the caller rejected with the failure, no pause
 * told, the failed step never run again — unless the framework holds the tree (parked held, the mark
 * kept). A cancel still outranks the failure. No timing: the interleavings are forced at the test's
 * gate or at the error write itself (a seam on `LeasedCheckpointSaver.putWrites`), and the virtual
 * clock runs no background renewal.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import {
  ExecutionHistoryRepository,
  ExecutionLeaseRepository,
  ExecutionRecordRepository,
} from "../../src/index.js";
import { LeasedCheckpointSaver } from "../../src/app/leased-checkpointer.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { isPause } from "../../src/app/lease-stopped.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import {
  ExecutionTreeRepository,
  InMemoryExecutionTreeRepository,
} from "../../src/infrastructure/execution-tree.repository.js";
import { UNWINDING_KEY } from "../../src/flow/runtime/compensation/unwinding-marks.js";
import { testWith } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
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
  behaviour,
  CancelFenceApplication,
  FenceWaitStart,
  resetParkingHold,
  resetSeen,
  seen,
} from "./fixtures/cancel-fence.workflow.js";

const test = testWith(CancelFenceApplication);
const pods = testWith(CancelFenceApplication, { instances: 2 });
const THREAD = "t-1700";

/** LangGraph's channel of a task's error write. */
const ERROR_WRITE = "__error__";

beforeEach(() => {
  resetFencedEffect();
  resetSeen();
  resetParkingHold();
  behaviour.isSwallowing = false;
  behaviour.failWith = undefined;
  behaviour.failAfterAbortWith = undefined;
});
afterEach(() => {
  letAllGo();
  behaviour.failWith = undefined;
  behaviour.failAfterAbortWith = undefined;
  vi.restoreAllMocks();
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

/** The root record on the thread. */
async function lastRecord(app: TestApp) {
  const [record] = await app.resolve(ExecutionRecordRepository).lastTurns("default", THREAD, 1);
  return record;
}

/** The execution, settled: its output or its error. */
const settled = (call: Promise<unknown>): Promise<{ output?: unknown; error?: unknown }> =>
  call.then(
    (output) => ({ output }),
    (error: unknown) => ({ error }),
  );

/**
 * The seam: `land` runs at the step's error write, after the step failed and before the write renews
 * the lease (`LeasedCheckpointSaver.putWrites`) — once.
 */
function atErrorWrite(land: () => Promise<unknown>): void {
  type PutWrites = (...args: Parameters<LeasedCheckpointSaver["putWrites"]>) => Promise<void>;
  const saver: { readonly prototype: { readonly putWrites: PutWrites } } = LeasedCheckpointSaver;
  const original = saver.prototype.putWrites;
  let isArmed = true;
  vi.spyOn(LeasedCheckpointSaver.prototype, "putWrites").mockImplementation(async function (
    this: LeasedCheckpointSaver,
    ...args: Parameters<LeasedCheckpointSaver["putWrites"]>
  ) {
    const [, writes] = args;
    if (isArmed && writes.some(([channel]) => channel === ERROR_WRITE)) {
      isArmed = false;
      await land();
    }
    return original.apply(this, args);
  });
}

/** The tree ended failed once: undone once, the record failed, the step never run again. */
async function expectFailedOnce(app: TestApp, declined: Error): Promise<void> {
  expect(seen.failing).toEqual([declined]);
  expect(seen.reserved).toEqual(["order-1"]);
  expect(seen.released).toEqual(["reservation-order-1"]);
  const record = await lastRecord(app);
  expect(record?.status).toBe("failed");
  // its kept record holds the run's values: never a header kept again once the tree's keys went
  const [kept] = await app
    .resolve(ExecutionHistoryRepository)
    .findAllByExecutionId(record?.runId ?? "");
  expect(kept).toMatchObject({
    status: "failed",
    start: { name: "fence-wait-start-workflow-start" },
    input: { text: "order-1" },
  });
  expect(kept?.compensations.map((undo) => undo.compensator.name)).toEqual([
    "release-reservation-action",
  ]);
}

/** The caller got the step's failure — never the pause — and no pause was told. */
function expectRejectedWith(ended: { output?: unknown; error?: unknown }, declined: Error): void {
  expect(ended.output).toBeUndefined();
  expect(causedBy(ended.error, declined)).toBe(true);
  expect(isPause(ended.error)).toBe(false);
  expect(seen.pauses).toEqual([]);
}

/** Nothing to unpause: the tree ended; the failed step is not run again. */
async function expectNothingToUnpause(app: TestApp, declined: Error): Promise<void> {
  await expect(app.unpause(THREAD)).rejects.toThrow();
  await settle();
  await expectFailedOnce(app, declined);
}

describe("#1700: a step that failed before its holder was told of an Immediate pause", () => {
  pods(
    "#1700 pause on another instance, told at the failure's error write: failed once, undone once, the caller gets the failure, no pause told, the step never re-run",
    async ({ apps }) => {
      const [first, second] = await pair(apps);
      const declined = new Error("declined");
      behaviour.failWith = declined;
      gates.before = 1;
      const call = settled(
        execute(first, FenceWaitStart, { text: "order-1" }, { threadId: THREAD }),
      );
      await frozenRuns(1);
      await second.pause(THREAD, { mode: InterruptMode.Immediate });
      letAllGo();
      const ended = await call;
      await settle();

      expectRejectedWith(ended, declined);
      await expectFailedOnce(first, declined);
      await expectNothingToUnpause(second, declined);
    },
  );

  pods(
    "#1700 pause on another instance landing at the failure's error write: failed once, the step never re-run",
    async ({ apps }) => {
      const [first, second] = await pair(apps);
      const declined = new Error("declined");
      behaviour.failWith = declined;
      atErrorWrite(() => second.pause(THREAD, { mode: InterruptMode.Immediate }));
      const ended = await settled(
        execute(first, FenceWaitStart, { text: "order-1" }, { threadId: THREAD }),
      );
      await settle();

      expectRejectedWith(ended, declined);
      await expectFailedOnce(first, declined);
      await expectNothingToUnpause(second, declined);
    },
  );

  test("#1700 pause on the holder's own instance landing at the failure's error write: failed once, the step never re-run", async ({
    app,
  }) => {
    const declined = new Error("declined");
    behaviour.failWith = declined;
    atErrorWrite(() => app.pause(THREAD, { mode: InterruptMode.Immediate }));
    const ended = await settled(
      execute(app, FenceWaitStart, { text: "order-1" }, { threadId: THREAD }),
    );
    await settle();

    expectRejectedWith(ended, declined);
    await expectFailedOnce(app, declined);
    await expectNothingToUnpause(app, declined);
  });

  test("#1700 failure after the holder was told of the pause: the step was interrupted, not failed — parked, and unpause runs it again", async ({
    app,
  }) => {
    const declined = new Error("declined after the abort");
    // the step waits for its run's abort, then fails on its own: the pause came first
    behaviour.failAfterAbortWith = declined;
    const call = settled(execute(app, FenceWaitStart, { text: "order-1" }, { threadId: THREAD }));
    await until(() => seen.waiting.length === 1, "the step waits for its abort");
    await app.pause(THREAD, { mode: InterruptMode.Immediate });
    const ended = await call;
    await settle();

    expect(ended.output).toMatchObject({
      status: ExecutionStatus.Paused,
      isExternallyPaused: true,
    });
    expect(seen.failing).toEqual([declined]);
    expect(seen.released).toEqual([]);
    expect(seen.pauses).toEqual([{ isExternallyPaused: true }]);
    expect((await lastRecord(app))?.status).toBe("paused");

    // the interrupted step runs again on unpause (#1341c): this time it fails before any abort
    behaviour.failAfterAbortWith = undefined;
    behaviour.failWith = declined;
    const unpaused = await settled(app.unpause(THREAD));
    await settle();
    expect(causedBy(unpaused.error, declined)).toBe(true);
    expect(seen.failing).toEqual([declined, declined]);
    expect(seen.released).toEqual(["reservation-order-1"]);
    expect((await lastRecord(app))?.status).toBe("failed");
  });

  test("#1700 a continued pass (after an unpause) whose step fails before a second pause lands at its error write: failed once, never parked again", async ({
    app,
  }) => {
    const declined = new Error("declined");
    // the first pass: the step is interrupted by a pause (it fails only after the abort) and parks
    behaviour.failAfterAbortWith = new Error("interrupted");
    const first = settled(execute(app, FenceWaitStart, { text: "order-1" }, { threadId: THREAD }));
    await until(() => seen.waiting.length === 1, "the step waits for its abort");
    await app.pause(THREAD, { mode: InterruptMode.Immediate });
    expect((await first).output).toMatchObject({ status: ExecutionStatus.Paused });
    await settle();

    // the continued pass: the step fails at once, and a second pause lands at its error write
    behaviour.failAfterAbortWith = undefined;
    behaviour.failWith = declined;
    atErrorWrite(() => app.pause(THREAD, { mode: InterruptMode.Immediate }));
    const unpaused = await settled(app.unpause(THREAD));
    await settle();

    expect(causedBy(unpaused.error, declined)).toBe(true);
    expect(isPause(unpaused.error)).toBe(false);
    expect(seen.failing.at(-1)).toBe(declined);
    expect(seen.failing.filter((failure) => failure === declined)).toHaveLength(1);
    expect(seen.released).toEqual(["reservation-order-1"]);
    // the first pass's pause only: the failure was never told as one
    expect(seen.pauses).toEqual([{ isExternallyPaused: true }]);
    expect((await lastRecord(app))?.status).toBe("failed");
    await expect(app.unpause(THREAD)).rejects.toThrow();
    await settle();
    expect(seen.failing.filter((failure) => failure === declined)).toHaveLength(1);
    expect(seen.released).toEqual(["reservation-order-1"]);
  });

  pods(
    "#1700 a cancel arriving with the pause at the failure's error write: the cancel outranks the failure — cancelled, undone once, the step never re-run",
    async ({ apps }) => {
      const [first, second] = await pair(apps);
      const declined = new Error("declined");
      behaviour.failWith = declined;
      atErrorWrite(async () => {
        await second.pause(THREAD, { mode: InterruptMode.Immediate });
        await second.cancel(THREAD, { reason: "withdrawn" });
      });
      const ended = await settled(
        execute(first, FenceWaitStart, { text: "order-1" }, { threadId: THREAD }),
      );
      await settle();

      expect(isPause(ended.error)).toBe(false);
      if (ended.output !== undefined)
        expect(ended.output).toMatchObject({ status: ExecutionStatus.Cancelled });
      expect(seen.failing).toEqual([declined]);
      expect(seen.released).toEqual(["reservation-order-1"]);
      expect(seen.pauses).toEqual([]);
      expect((await lastRecord(first))?.status).toBe("cancelled");
      await expect(second.unpause(THREAD)).rejects.toThrow();
      await settle();
      expect(seen.failing).toEqual([declined]);
      expect(seen.released).toEqual(["reservation-order-1"]);
    },
  );

  test("#1700 the framework's hold at the failure's error write: parked held with the failure marked; after the lift the tree ends failed, undone once, the step never re-run", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const declined = new Error("declined");
    behaviour.failWith = declined;
    const holds = app.resolve(ExecutionLeaseRepository);
    let root = "";
    atErrorWrite(async () => {
      root = (await lastRecord(app))?.runId ?? "";
      await holds.raiseFrameworkHold(
        { tenantId: "default", rootExecutionId: root },
        { reason: HoldReason.RequiredInputMissing },
      );
    });
    const ended = await settled(
      execute(app, FenceWaitStart, { text: "order-1" }, { threadId: THREAD }),
    );
    await settle();

    // held: nothing ended, nothing undone, the failure durably marked
    expect(ended.output).toMatchObject({ status: ExecutionStatus.Paused, isHeld: true });
    expect(seen.failing).toEqual([declined]);
    expect(seen.released).toEqual([]);
    const tree = { tenantId: "default", rootExecutionId: root };
    const trees = app.resolve(ExecutionTreeRepository);
    expect(await trees.findByIdInTree(tree, UNWINDING_KEY)).toBeDefined();
    expect((await lastRecord(app))?.status).not.toBe("failed");

    await app.liftHold({ executionId: root });
    await liveUntil(clock, () => seen.released.length > 0, 12);
    await until(() => seen.released.length === 1, "the lifted tree is ended from its mark");
    await settle();
    await expectFailedOnce(app, declined);
  });

  pods(
    "#1700 the holder dies right after marking the failure: the recovery sweep ends the tree failed from the mark, undone once, the step never re-run",
    async ({ apps, clock, leases }) => {
      const [first, second] = await pair(apps);
      const declined = new Error("declined");
      behaviour.failWith = declined;
      // the holder stops once its failure is marked: its lease store answers nothing, its pass waits
      let thaw = (): void => undefined;
      const thawed = new Promise<void>((resolve) => {
        thaw = resolve;
      });
      let isMarked = false;
      type Save = (
        ...args: Parameters<InMemoryExecutionTreeRepository["saveIfAbsentInTree"]>
      ) => ReturnType<InMemoryExecutionTreeRepository["saveIfAbsentInTree"]>;
      const repository: { readonly prototype: { readonly saveIfAbsentInTree: Save } } =
        InMemoryExecutionTreeRepository;
      const save = repository.prototype.saveIfAbsentInTree;
      vi.spyOn(InMemoryExecutionTreeRepository.prototype, "saveIfAbsentInTree").mockImplementation(
        async function (
          this: InMemoryExecutionTreeRepository,
          ...args: Parameters<InMemoryExecutionTreeRepository["saveIfAbsentInTree"]>
        ) {
          const saved = await save.apply(this, args);
          if (args[1] === UNWINDING_KEY && !isMarked) {
            isMarked = true;
            leases.freeze(first);
            await thawed;
          }
          return saved;
        },
      );
      atErrorWrite(() => second.pause(THREAD, { mode: InterruptMode.Immediate }));
      const call = settled(
        execute(first, FenceWaitStart, { text: "order-1" }, { threadId: THREAD }),
      );
      await until(() => isMarked, "the failure is marked");
      expect(seen.failing).toEqual([declined]);
      expect(seen.released).toEqual([]);

      // the dead holder's lease runs out; the other instance's sweep ends the tree from the mark
      await liveUntil(clock, () => seen.released.length > 0, 24);
      await until(() => seen.released.length === 1, "the sweep ends the tree");
      await settle();
      await expectFailedOnce(second, declined);

      // the holder comes back: it ends nothing again and runs nothing
      thaw();
      leases.thaw(first);
      const ended = await call;
      await liveUntil(clock, () => false, 3);
      await settle();
      expect(isPause(ended.error)).toBe(false);
      expect(seen.pauses).toEqual([]);
      await expectFailedOnce(second, declined);
      await expect(second.unpause(THREAD)).rejects.toThrow();
      await settle();
      await expectFailedOnce(second, declined);
    },
  );
});

/** Advances live time in steps of 10 s until `done`, at most `steps` times. */
async function liveUntil(clock: VirtualClock, done: () => boolean, steps: number): Promise<void> {
  for (let step = 0; step < steps && !done(); step += 1) {
    await clock.advance(seconds(10));
    await settle();
  }
}
