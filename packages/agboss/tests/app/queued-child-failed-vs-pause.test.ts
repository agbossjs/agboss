/**
 * #1700 — a `ChildPlacement.AnyWorker` child (run by another instance's worker) whose step already
 * failed meets an `Immediate` pause of its tree at its own error write. The child's step fails; at its
 * error write the thread is paused and the worker's watch looks (10 s of the test's clock), aborting the
 * child's run with the pause — after the step had failed. LangChain's stream drops a rejection that comes
 * after its signal's abort, so the child's run rejected with the pause: the worker parked the child (its
 * row left `Running`), and the unpaused parent's wait had a worker run the failed step again. The
 * child's failure must survive the pause: its row ends `Failed` with the step's failure, and the step
 * is never run again. No timing: the gate and the seam at the error write order the interleaving, and
 * the clock is the test's `VirtualClock`.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRecordRepository } from "../../src/index.js";
import { LeasedCheckpointSaver } from "../../src/app/leased-checkpointer.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { settle } from "./fixtures/fence-takeover.js";
import type { ItemDto } from "../flow/runtime/fixtures/fan-out.workflow.js";
import {
  openGate,
  RemoteChildYieldApplication,
  resetYield,
  YieldOneWorkflowStart,
  yieldSeen,
} from "./fixtures/remote-child-yield.workflow.js";

const test = testWith(RemoteChildYieldApplication, { instances: 2 });
const THREAD = "t-1700-queued-child";
const ITEM = "gate-1700";

/** LangGraph's channel of a task's error write. */
const ERROR_WRITE = "__error__";

beforeEach(resetYield);
afterEach(() => {
  openGate();
  vi.restoreAllMocks();
});

/** Both instances, the second ready first: its worker claims what the first queues. */
async function bothReady(apps: readonly TestApp[]): Promise<readonly [TestApp, TestApp]> {
  const [a, b] = apps;
  if (a === undefined || b === undefined) throw new Error("the test runs two instances");
  await b.ready();
  await a.ready();
  return [a, b];
}

/** `steps` times 10 s of the clock: every live holder renews and every worker looks on the way. */
async function liveFor(clock: VirtualClock, steps: number): Promise<void> {
  for (let step = 0; step < steps; step += 1) {
    await clock.advance(seconds(10));
    await settle();
  }
}

/** The seam: `land` runs at the first error write, after the step failed and before the write. */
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

/** How many times the child's step ran. */
const runsOfTheStep = (): number => yieldSeen.runs.filter((run) => run.name === ITEM).length;

const item: ItemDto = { name: ITEM, delay: 0, outcome: "fail" };

describe("#1700: a queued child's step that failed before its worker was told of an Immediate pause", () => {
  test("#1700 the child ends failed with its step's failure, never parked: the unpaused parent fails, the step never re-run", async ({
    apps,
    clock,
  }) => {
    const [first, second] = await bothReady(apps);
    const call = execute(first, YieldOneWorkflowStart, item, { threadId: THREAD }).then(
      (output) => ({ output }),
      (error: unknown) => ({ error }),
    );
    await until(() => yieldSeen.runs.length === 1, "the child at its gate");
    // the step fails past the gate; at its error write the tree is paused and the worker looks
    atErrorWrite(async () => {
      await second.pause(THREAD, { mode: InterruptMode.Immediate });
      await liveFor(clock, 1);
    });
    openGate();
    await liveFor(clock, 3);
    await call;

    // the parent's own pass was paused (the tree's pause): unpause it, it reads its child's end
    await first.unpause(THREAD).catch(() => undefined);
    await liveFor(clock, 6);
    await settle();

    expect(runsOfTheStep()).toBe(1);
    const [record] = await first.resolve(ExecutionRecordRepository).lastTurns("default", THREAD, 1);
    expect(record?.status).toBe("failed");
    expect(record?.stopReason).toContain(`item ${ITEM} failed`);
  });

  test("#1700 a step stopped by the pause the worker saw first was interrupted, not failed: the child parks, and the unpaused parent's wait runs it again", async ({
    apps,
    clock,
  }) => {
    const [first, second] = await bothReady(apps);
    const call = execute(first, YieldOneWorkflowStart, item, { threadId: THREAD }).then(
      (output) => ({ output }),
      (error: unknown) => ({ error }),
    );
    await until(() => yieldSeen.runs.length === 1, "the child at its gate");
    // the worker looks first: the step, still at its gate, is aborted by the pause
    await second.pause(THREAD, { mode: InterruptMode.Immediate });
    await liveFor(clock, 3);
    const paused = await call;
    expect(paused).toMatchObject({ output: { status: "paused", isExternallyPaused: true } });
    expect(runsOfTheStep()).toBe(1);

    openGate();
    await first.unpause(THREAD).catch(() => undefined);
    await liveFor(clock, 6);
    await settle();

    // the interrupted step ran again (#1341c); it failed for real then, as itself
    expect(runsOfTheStep()).toBe(2);
    const [record] = await first.resolve(ExecutionRecordRepository).lastTurns("default", THREAD, 1);
    expect(record?.status).toBe("failed");
    expect(record?.stopReason).toContain(`item ${ITEM} failed`);
  });

  test("#1700 a cancel arriving at the failed step's error write outranks the failure: the tree ends cancelled, the step never re-run", async ({
    apps,
    clock,
  }) => {
    const [first, second] = await bothReady(apps);
    const call = execute(first, YieldOneWorkflowStart, item, { threadId: THREAD }).then(
      (output) => ({ output }),
      (error: unknown) => ({ error }),
    );
    await until(() => yieldSeen.runs.length === 1, "the child at its gate");
    atErrorWrite(async () => {
      await second.pause(THREAD, { mode: InterruptMode.Immediate });
      await second.cancel(THREAD, { reason: "withdrawn" });
      await liveFor(clock, 1);
    });
    openGate();
    await liveFor(clock, 6);
    await call;
    await settle();

    expect(runsOfTheStep()).toBe(1);
    const [record] = await first.resolve(ExecutionRecordRepository).lastTurns("default", THREAD, 1);
    expect(record?.status).toBe("cancelled");
    await expect(first.unpause(THREAD)).rejects.toThrow();
    await liveFor(clock, 3);
    expect(runsOfTheStep()).toBe(1);
  });
});
