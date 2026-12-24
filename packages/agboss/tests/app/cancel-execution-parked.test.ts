/**
 * #1152: `cancelExecution` — the cancel of one tree an erasure and an A2A task use — of a tree an operator parked. Nobody holds
 * its lease and it rests at no pause, so the call ends it itself, with its undo, and does not leave it to a sweep.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRecordRepository } from "../../src/index.js";
import { ExecutionCancelOutcome, executionControlOf } from "../../src/app/execution-control.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import {
  frozenRuns,
  gates,
  letAllGo,
  resetFencedEffect,
} from "./fixtures/fenced-effect.workflow.js";
import {
  behaviour,
  CancelFenceApplication,
  FenceChargeStart,
  resetParkingHold,
  resetSeen,
  seen,
} from "./fixtures/cancel-fence.workflow.js";

const test = testWith(CancelFenceApplication, { instances: 2 });
const THREAD = "t-parked";

beforeEach(() => {
  resetFencedEffect();
  resetSeen();
  resetParkingHold();
  behaviour.isSwallowing = false;
  behaviour.failWith = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  letAllGo();
});

describe("#1152: cancelExecution of a tree an operator parked", () => {
  test("ends it, its undo run once, also on an instance that never ran it", async ({ apps }) => {
    const [first, second] = apps as readonly [TestApp, TestApp];
    await first.ready();
    await second.ready();
    gates.before = 1;
    const call = execute(first, FenceChargeStart, { text: "order-1" }, { threadId: THREAD });
    call.catch(() => undefined);
    await frozenRuns(1);
    await first.pause(THREAD, { mode: InterruptMode.Immediate });
    letAllGo();
    const parked = await call;
    expect(parked).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });
    const tree = { tenantId: "default", rootExecutionId: parked.executionId, threadId: THREAD };
    const control = definedOf(executionControlOf(second), "the control");

    expect(await control.cancelExecution(tree)).toBe(ExecutionCancelOutcome.Ended);

    const [record] = await second
      .resolve(ExecutionRecordRepository)
      .lastTurns("default", THREAD, 1);
    expect(record?.status).toBe("cancelled");
    expect(seen.fenced.filter(({ name }) => name === "release")).toHaveLength(1);
    expect(await control.cancelExecution(tree)).toBe(ExecutionCancelOutcome.AlreadyOver);
  });
});
