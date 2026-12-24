/**
 * review-014 A1: an operator's `app.unpause` with `{ actor, anyOwner: true }` continues the tree as the thread's
 * owner — the steps after it read the owner's `executionContext.ownerId`, never `undefined` — like resume, recovery
 * and expiry do; the actor is kept for the status history only.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { StatusTrigger } from "../../src/turns/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import {
  Gate,
  GateAgent,
  GateApplication,
  GateStart,
  NoteDto,
  stopSeen,
} from "./fixtures/stop.workflow.js";

const test = testWith(GateApplication);
const OPERATOR = { id: "sre-oncall" };

beforeEach(() => {
  stopSeen.payments.length = 0;
  stopSeen.payers.length = 0;
  stopSeen.cleanups.length = 0;
  delete stopSeen.open;
  delete stopSeen.started;
});

const begun = (): Promise<string> =>
  new Promise<string>((resolve) => {
    stopSeen.started = resolve;
  });

describe("A1: an operator's unpause with anyOwner runs the tree as its owner", () => {
  test("the step after the unpause reads the thread owner's ownerId; the history names the actor", async ({
    app,
    mockModel,
  }) => {
    mockModel(GateAgent).thenReturn(
      callTool(Gate, { text: "a" }),
      replyWith(NoteDto, { text: "x" }),
    );
    const started = begun();
    const run = execute(app, GateStart, { text: "go" }, { ownerId: "user-42" });
    const threadId = await started;
    await app.pause(threadId, { mode: InterruptMode.Immediate, actor: OPERATOR, anyOwner: true });
    expect((await run).status).toBe(ExecutionStatus.Paused);

    const next = begun();
    const resumed = app.unpause(threadId, { actor: OPERATOR, anyOwner: true });
    await next;
    stopSeen.open?.();
    const done = await resumed;

    expect(done.status).toBe(ExecutionStatus.Finished);
    expect(stopSeen.payers).toEqual(["user-42"]);
    const unpaused = (await app.getStatusHistory(threadId)).find(
      (row) => row.trigger === StatusTrigger.Unpause,
    );
    expect(unpaused).toMatchObject({ actor: "sre-oncall" });
  });

  test("the owner's own unpause keeps its ownerId", async ({ app, mockModel }) => {
    mockModel(GateAgent).thenReturn(
      callTool(Gate, { text: "a" }),
      replyWith(NoteDto, { text: "x" }),
    );
    const started = begun();
    const run = execute(app, GateStart, { text: "go" }, { ownerId: "user-42" });
    const threadId = await started;
    await app.pause(threadId, { mode: InterruptMode.Immediate, ownerId: "user-42" });
    await run;

    const next = begun();
    const resumed = app.unpause(threadId, { ownerId: "user-42" });
    await next;
    stopSeen.open?.();

    expect((await resumed).status).toBe(ExecutionStatus.Finished);
    expect(stopSeen.payers).toEqual(["user-42"]);
  });

  test("an operator's unpause of a thread no one owns runs it as no one", async ({
    app,
    mockModel,
  }) => {
    mockModel(GateAgent).thenReturn(
      callTool(Gate, { text: "a" }),
      replyWith(NoteDto, { text: "x" }),
    );
    const started = begun();
    const run = execute(app, GateStart, { text: "go" });
    const threadId = await started;
    await app.pause(threadId, { mode: InterruptMode.Immediate, actor: OPERATOR, anyOwner: true });
    await run;

    const next = begun();
    const resumed = app.unpause(threadId, { actor: OPERATOR, anyOwner: true });
    await next;
    stopSeen.open?.();

    expect((await resumed).status).toBe(ExecutionStatus.Finished);
    expect(stopSeen.payers).toEqual([undefined]);
  });
});
