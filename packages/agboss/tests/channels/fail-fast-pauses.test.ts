/**
 * #267 AC10: a `FailFast` failure cancels its launch, paused siblings too — their pauses are
 * withdrawn (`Cancelled`), the tree goes on to the join instead of waiting, and a late answer gets
 * `PauseError.Closed`; a join's deadline counts elapsed time, pauses included (#279:
 * `tests/flow/runtime/quorum-deadline.test.ts`).
 */
import { StepError } from "../../src/core/error-families/step-errors.js";
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { beforeEach, describe, expect } from "vitest";
import { PauseClosedReason, PauseStatus } from "../../src/index.js";
import { callTool, failWith, ModelFailure, testWith, waitFor } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  AuditCheckAgent,
  AuditRefundAgent,
  AuditWorkflowStart,
  pauseStore,
  PausesApplication,
  RefundTool,
  resetPauses,
  seen,
} from "./fixtures/pauses.workflow.js";
import { answerFor, askFor, manager, until } from "./fixtures/pause-scripts.js";

const test = testWith(PausesApplication, { storage: "listed" });

beforeEach(resetPauses);

describe("#267 AC10: FailFast drops the paused siblings' pauses", () => {
  test("a sibling fails after a branch paused: the pause is withdrawn, the execution fails with the sibling's error", async ({
    app,
    clock,
    mockModel,
  }) => {
    mockModel(AuditRefundAgent).thenReturn(callTool(RefundTool, { orderId: "7" }));
    mockModel(AuditCheckAgent).thenReturn(waitFor(seconds(5)), failWith(ModelFailure.Timeout));
    const run = execute(app, AuditWorkflowStart, { orderId: "7" });
    run.catch(() => undefined);
    await until(() => seen.asks.length === 1);

    await clock.advance(seconds(5));

    // the join runs in the pass that took the withdrawal: the sibling's own error object, kept
    await expect(run).rejects.toBeInstanceOf(StepError.Agent);
    await expect(run).rejects.toMatchObject({ agent: "audit-check-agent" });
    const stored = await pauseStore().findByTenantIdAndPauseId("default", askFor("7").pauseId);
    expect(stored?.status).toBe(PauseStatus.Cancelled);
    expect(seen.pauses).toEqual([]);
    await expect(app.resume(answerFor("7"), manager)).rejects.toMatchObject({
      code: "pause.closed",
      reason: PauseClosedReason.Withdrawn,
    });
    expect(seen.refunds).toEqual([]);
  });
});
