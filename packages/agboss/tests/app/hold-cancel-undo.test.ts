/**
 * #1458 AC6: an operator cancels a held execution — its open undo entries run then and not before. A room is
 * reserved (an undoable action), the guest's approval is open, the framework holds the tree: neither the hold,
 * nor the sweeps, nor the next instance releases the room; `app.cancelHeld` releases it, once.
 */
import { beforeEach, describe, expect } from "vitest";
import { HeldChangeOutcome } from "../../src/app/hold-types.js";
import { CompensationReason, ExecutionLeaseRepository } from "../../src/index.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { callTool, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { UndoDesk } from "../flow/runtime/fixtures/undo.workflow.js";
import {
  AskGuestTool,
  GuestAgent,
  UnwindGuestWorkflowStart,
  UnwindPauseApplication,
} from "../flow/runtime/fixtures/unwind-pause.workflow.js";
import { unwindSeen } from "../flow/runtime/fixtures/unwind.workflow.js";

const test = testWith(UnwindPauseApplication);
const GUEST = { guest: "ada" };

beforeEach(() => {
  unwindSeen.undos.length = 0;
  unwindSeen.errors.length = 0;
});

const releasedIds = (desk: { release: { mock: { calls: unknown[][] } } }): unknown[] =>
  desk.release.mock.calls.map(([id]) => id);

const treeOf = (executionId: string) => ({ tenantId: "default", rootExecutionId: executionId });

const hold = (app: TestApp, executionId: string) =>
  app
    .resolve(ExecutionLeaseRepository)
    .raiseFrameworkHold(treeOf(executionId), { reason: HoldReason.RestoredValueInvalid });

describe("#1458 AC6: a held execution's undo", () => {
  test("runs at the operator's cancel, once, and not before: not at the hold, not at a sweep, not on the next instance", async ({
    app,
    clock,
    mockModel,
    mockService,
    recoverApp,
  }) => {
    const desk = mockService(UndoDesk);
    desk.reserve.mockImplementation((kind: string) => Promise.resolve(`${kind}-1`));
    mockModel(GuestAgent).thenReturn(callTool(AskGuestTool, GUEST));
    const paused = await execute(app, UnwindGuestWorkflowStart, GUEST, { threadId: "t-1" });
    expect(paused.pending).toHaveLength(1);
    await hold(app, paused.executionId);
    const restarted = await recoverApp();
    await restarted.ready();
    for (let sweep = 0; sweep < 3; sweep += 1) await clock.advance(SWEEP_EVERY);
    expect(releasedIds(desk)).toEqual([]);
    expect(unwindSeen.undos).toEqual([]);

    const cancelled = await restarted.cancelHeld({ executionId: paused.executionId });

    expect(cancelled).toMatchObject({ matched: 1, changed: 1 });
    expect(cancelled.items[0]?.outcome).toBe(HeldChangeOutcome.Cancelled);
    expect(releasedIds(desk)).toEqual(["room-1"]);
    expect(unwindSeen.undos.map((event) => event.reason)).toEqual([
      CompensationReason.ExecutionCancelled,
    ]);
    for (let sweep = 0; sweep < 3; sweep += 1) await clock.advance(SWEEP_EVERY);
    expect(releasedIds(desk)).toEqual(["room-1"]);
    expect((await restarted.listHeld({ executionId: paused.executionId })).items).toEqual([]);
  });

  test("a dry run of the cancel undoes nothing and leaves the hold", async ({
    app,
    mockModel,
    mockService,
  }) => {
    const desk = mockService(UndoDesk);
    desk.reserve.mockImplementation((kind: string) => Promise.resolve(`${kind}-1`));
    mockModel(GuestAgent).thenReturn(callTool(AskGuestTool, GUEST));
    const paused = await execute(app, UnwindGuestWorkflowStart, GUEST, { threadId: "t-1" });
    await hold(app, paused.executionId);

    const dry = await app.cancelHeld({ executionId: paused.executionId, dryRun: true });

    expect(dry.items[0]?.outcome).toBe(HeldChangeOutcome.Would);
    expect(releasedIds(desk)).toEqual([]);
    expect((await app.listHeld()).items.map((one) => one.executionId)).toEqual([
      paused.executionId,
    ]);
  });
});
