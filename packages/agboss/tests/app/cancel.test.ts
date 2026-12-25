import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { beforeEach, describe, expect } from "vitest";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import {
  blocking,
  Charge,
  Clerk,
  ReceiptDto,
  resetSeen,
  seen,
  Start,
  Wait,
  CheckoutApplication,
} from "./fixtures/run-context.workflow.js";
import { execute, answerOf } from "../helpers/flow.js";
import { ExecutionStatus } from "../../src/app/types.js";

const approve = { approved: true };
const test = testWith(CheckoutApplication);

beforeEach(resetSeen);

/** Starts a run whose clerk waits in a long tool call; resolves with its thread once it waits. */
function waitingRun(run: () => Promise<unknown>): {
  done: Promise<unknown>;
  thread: Promise<string>;
} {
  const thread = new Promise<string>((resolve) => {
    blocking.started = resolve;
  });
  return { done: run(), thread };
}

describe("#187 AC1: after cancelling a paused run, approving it does not execute the tool", () => {
  test("cancel drops the pause: resume throws PauseError.Closed and the tool never runs", async ({
    app,
    mockModel,
  }) => {
    // the run pauses at the charge's approval and is cancelled there: no receipt
    mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }));
    const paused = await execute(app, Start, { text: "charge" });

    const cancelled = await app.cancel(paused.threadId);
    const resumed = app.resume(answerOf(paused, approve));

    expect(paused.status).toBe(ExecutionStatus.Paused);
    expect(cancelled).toEqual({ cancelled: true, isUndoPending: false });
    await expect(resumed).rejects.toBeInstanceOf(PauseError.Closed);
    expect(seen.charges).toEqual([]);
    expect(seen.payments).toEqual([]);
    expect(await app.cancel(paused.threadId)).toEqual({ cancelled: false, isUndoPending: false });
  });

  test("the cancel holds after a restart: the recovered app cannot resume it either", async ({
    app,
    recoverApp,
    mockModel,
  }) => {
    // the run pauses at the charge's approval and is cancelled there: no receipt
    mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }));
    const paused = await execute(app, Start, { text: "charge" });
    await app.cancel(paused.threadId);

    const restarted = await recoverApp();

    await expect(restarted.resume(answerOf(paused, approve))).rejects.toBeInstanceOf(
      PauseError.Closed,
    );
    expect(seen.charges).toEqual([]);
  });

  test("a thread with nothing running or paused is not cancelled", async ({ app, mockModel }) => {
    mockModel(Clerk).thenReturn(replyWith(ReceiptDto, { text: "nothing" }));
    const done = await execute(app, Start, { text: "hi" });

    expect(await app.cancel(done.threadId)).toEqual({ cancelled: false, isUndoPending: false });
  });

  test("#261: a thread the tenant does not have is ExecutionError.UnknownThread", async ({
    app,
  }) => {
    await expect(app.cancel("no-such-thread")).rejects.toBeInstanceOf(ExecutionError.UnknownThread);
  });
});

describe("#187 AC2: cancelling a running run stops it before the next model/tool call", () => {
  test("cancel aborts executionContext.signal of the call in flight and the run rejects as cancelled", async ({
    app,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(callTool(Wait, { text: "a long job" }));
    const run = waitingRun(() => execute(app, Start, { text: "wait" }));
    const thread = await run.thread;

    const cancelled = await app.cancel(thread);

    expect(cancelled).toEqual({ cancelled: true, isUndoPending: true });
    await expect(run.done).resolves.toMatchObject({ status: ExecutionStatus.Cancelled });
    expect(seen.blocked).toHaveLength(1);
    expect(seen.blocked[0]?.aborted).toBe(true);
    expect(mockModel(Clerk).requests).toHaveLength(1);
    expect(seen.payments).toEqual([]);
    expect(await app.cancel(thread)).toEqual({ cancelled: false, isUndoPending: false });
  });

  test("a resumed run in flight is cancelled the same way", async ({ app, mockModel }) => {
    mockModel(Clerk).thenReturn(
      callTool(Charge, { text: "10 USD" }),
      callTool(Wait, { text: "a receipt" }),
    );
    const paused = await execute(app, Start, { text: "charge, then wait" });
    const run = waitingRun(() => app.resume(answerOf(paused, approve)));
    await run.thread;

    expect(await app.cancel(paused.threadId)).toEqual({ cancelled: true, isUndoPending: true });
    await expect(run.done).resolves.toMatchObject({ status: ExecutionStatus.Cancelled });
    expect(seen.charges).toHaveLength(1);
    expect(mockModel(Clerk).requests).toHaveLength(2);
    await expect(app.resume(answerOf(paused, approve))).rejects.toBeInstanceOf(PauseError.Closed);
  });
});
