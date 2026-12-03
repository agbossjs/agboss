/**
 * #1458 fault scenario 1 and the hold's two slots: the instance freezes the tree (the framework's hold, its
 * fence raised) while a step is in flight — the step's later write is fenced, the call resolves paused with
 * `isHeld`, the step after it never runs, and neither the sweeps of this instance nor the next one's run it
 * (the held tree is found held, not recovered). An operator's `app.unpause` lifts only the pause slot.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionLeaseRepository, ExecutionRecordRepository } from "../../src/index.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { assertNotExternallyPaused } from "../../src/app/external-pause.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { RENEW_EVERY } from "../../src/app/lease-fence.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { StatusTrigger, ThreadStatus } from "../../src/turns/index.js";
import { callTool, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { Gate, GateAgent, GateApplication, GateStart, stopSeen } from "./fixtures/stop.workflow.js";

const test = testWith(GateApplication);

beforeEach(() => {
  stopSeen.payments.length = 0;
  stopSeen.cleanups.length = 0;
  stopSeen.cleanupErrors.length = 0;
  delete stopSeen.open;
  delete stopSeen.started;
});

const begun = (): Promise<string> =>
  new Promise<string>((resolve) => {
    stopSeen.started = resolve;
  });

describe("#1458 fault 1: the tree is frozen by the framework while a step is in flight", () => {
  test("the step after the gate never runs; no sweep, of this instance or the next one, runs it", async ({
    app,
    clock,
    mockModel,
    recoverApp,
  }) => {
    mockModel(GateAgent).thenReturn(callTool(Gate, { text: "a" }));
    const started = begun();
    const run = execute(app, GateStart, { text: "go" });
    const threadId = await started;
    const tree = { tenantId: "default", rootExecutionId: stopSeen.executionId ?? "" };
    const leases = app.resolve(ExecutionLeaseRepository);

    // the instance freezes the tree (as it does at a checkpoint no key opens), then the step returns
    const hold = await leases.raiseFrameworkHold(tree, {
      reason: HoldReason.RequiredInputMissing,
      heldByBuildId: "build-a",
    });
    // the holder reads the fence row at its next renewal and aborts the step in flight (Immediate)
    await clock.advance(RENEW_EVERY);
    const held = await run;

    expect(hold).toMatchObject({ holdEpoch: 1, liftAt: null });
    expect(held).toMatchObject({
      status: ExecutionStatus.Paused,
      isHeld: true,
      holdReason: HoldReason.RequiredInputMissing,
    });
    expect(stopSeen.payments).toEqual([]);
    await clock.advance(SWEEP_EVERY);
    await clock.advance(SWEEP_EVERY);
    const records = app.resolve(ExecutionRecordRepository);
    expect((await records.lastTurns("default", threadId, 1))[0]?.status).toBe("paused");
    expect(stopSeen.payments).toEqual([]);
    const restarted = await recoverApp();
    await restarted.ready();
    await clock.advance(SWEEP_EVERY);
    await clock.advance(SWEEP_EVERY);
    await clock.advance(SWEEP_EVERY);
    expect(stopSeen.payments).toEqual([]);
    expect((await restarted.resolve(ExecutionLeaseRepository).pauseOf(tree)).hold).toMatchObject({
      reason: HoldReason.RequiredInputMissing,
      holdEpoch: 1,
    });
    const history = await restarted.getStatusHistory(threadId);
    expect(history.at(-1)).toMatchObject({ toStatus: ThreadStatus.Held });
    expect(history.filter((row) => row.trigger === StatusTrigger.Hold)).toHaveLength(1);
  });

  test("an operator's unpause lifts the pause slot only: the tree stays held and its output says so", async ({
    app,
    mockModel,
  }) => {
    mockModel(GateAgent).thenReturn(callTool(Gate, { text: "a" }));
    const started = begun();
    const run = execute(app, GateStart, { text: "go" });
    const threadId = await started;
    const tree = { tenantId: "default", rootExecutionId: stopSeen.executionId ?? "" };
    await app.pause(threadId, { mode: InterruptMode.Immediate });
    await run;
    await app.resolve(ExecutionLeaseRepository).raiseFrameworkHold(tree, {
      reason: HoldReason.RestoredValueInvalid,
    });

    const unpaused = await app.unpause(threadId);

    expect(unpaused).toMatchObject({
      status: ExecutionStatus.Paused,
      isHeld: true,
      holdReason: HoldReason.RestoredValueInvalid,
    });
    expect(stopSeen.payments).toEqual([]);
    const marks = await app.resolve(ExecutionLeaseRepository).pauseOf(tree);
    expect(marks.pause).toBeUndefined();
    expect(marks.hold?.reason).toBe(HoldReason.RestoredValueInvalid);
  });
});

describe("#1458: app.resume of an answer on a held tree is refused", () => {
  test("ExecutionError.Held names the lift, not app.unpause", async () => {
    const leases = {
      pauseOf: () =>
        Promise.resolve({
          hold: {
            reason: HoldReason.CheckpointUnreadable,
            heldAt: 0,
            liftAt: null,
            holdEpoch: 1,
          },
        }),
    };

    const refused = assertNotExternallyPaused(leases, { tenantId: "t", rootExecutionId: "r" });

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.Held);
    await expect(refused).rejects.toThrow("app.liftHold");
  });
});
