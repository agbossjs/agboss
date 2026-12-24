import { beforeEach, describe, expect } from "vitest";
import { ExecutionStatus, IdempotencyError } from "../../src/index.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { OwnTreeStart, ownTreeSeen } from "./fixtures/own-tree-call.workflow.js";
import {
  RunOnceApplication,
  runOnceCall,
  RunOnceStart,
  SqliteRunOnceApplication,
} from "./fixtures/run-once-call.workflow.js";

/**
 * #1894: inside `Idempotency.runOnce` a call of the application that starts or moves an execution is refused, on every
 * store and at every attempt alike: the transaction covers none of what the other execution does.
 */
sqliteFilePerTest();
beforeEach(() => {
  ownTreeSeen.steps.length = 0;
  ownTreeSeen.call = () => Promise.resolve();
  runOnceCall.inside = () => Promise.resolve();
  runOnceCall.errors.length = 0;
});

const X = "thread-X";
const operator = { actor: { id: "op-1" } };
const answer = { pauseId: "pause-1", decision: { approved: true } };

/** Every call that starts, answers or changes an execution, or erases what was kept of one. */
const REFUSED: Readonly<Record<string, (app: TestApp) => Promise<unknown>>> = {
  execute: (app) => execute(app, OwnTreeStart, { seat: "X" }, { threadId: X }),
  simulate: (app) => app.simulate(OwnTreeStart, { seat: "X" } as never, { threadId: X }),
  // a durable queue with a business key of its own, not an outbox of the caller's transaction
  enqueue: (app) => app.enqueue(OwnTreeStart, { seat: "X" } as never, { threadId: X }),
  fork: (app) => app.fork({ executionId: "execution-1", fromStep: "send-ticket-action" }),
  resume: (app) => app.resume(answer),
  enqueueResume: (app) => app.enqueueResume(answer),
  setPauseTimeout: (app) => app.setPauseTimeout({ pauseId: "pause-1" } as never),
  reassignPause: (app) => app.reassignPause({ pauseId: "pause-1" }),
  cancel: (app) => app.cancel(X),
  stop: (app) => app.stop(X),
  pause: (app) => app.pause(X),
  unpause: (app) => app.unpause(X),
  steer: (app) => app.steer(X, { ...operator, instruction: "go on" }),
  liftHold: (app) => app.liftHold({ executionId: "execution-1" }),
  cancelHeld: (app) => app.cancelHeld({ executionId: "execution-1" }),
  recordFeedback: (app) => app.recordFeedback({ executionId: "execution-1" } as never),
  eraseData: (app) => app.eraseData({ ownerId: "ann" }),
  cancelErasure: (app) => app.cancelErasure("job-1"),
};

for (const [store, application] of [
  ["in memory", RunOnceApplication],
  ["on SQLite", SqliteRunOnceApplication],
] as const) {
  const test = testWith(application, { storage: "listed" });

  describe(`#1894: a call of the application inside runOnce, ${store}`, () => {
    for (const [name, call] of Object.entries(REFUSED))
      test(`app.${name} is refused, twice alike`, async ({ app }) => {
        runOnceCall.inside = () => call(app);

        const output = await execute(app, RunOnceStart, { seat: "Y" }, { threadId: "thread-Y" });

        expect(output.status).toBe(ExecutionStatus.Finished);
        const refusal = {
          code: "idempotency.external-call-in-transaction",
          message: expect.stringContaining(`app.${name} inside runOnce "book"`) as string,
        };
        expect(runOnceCall.errors).toMatchObject([refusal, refusal]);
        expect(ownTreeSeen.steps).toEqual([]);
        expect(await app.getStatusHistory(X)).toEqual([]);
      });

    test("a refused unpause leaves the other execution paused, to be lifted after runOnce", async ({
      app,
    }) => {
      ownTreeSeen.call = (threadId) => app.pause(threadId);
      await execute(app, OwnTreeStart, { seat: "X" }, { threadId: X });
      runOnceCall.inside = () => app.unpause(X);

      await execute(app, RunOnceStart, { seat: "Y" }, { threadId: "thread-Y" });

      expect(runOnceCall.errors[0]).toBeInstanceOf(IdempotencyError.ExternalCallInTransaction);
      expect(ownTreeSeen.steps).not.toContain("sent X");
      expect((await app.unpause(X)).status).toBe(ExecutionStatus.Finished);
    });
  });
}

testWith(RunOnceApplication)("a call that only reads is let through", async ({ app }) => {
  const read: unknown[] = [];
  runOnceCall.inside = async () => {
    read.push(await app.getStatusHistory(X), (await app.listPauses()).items.length);
    read.push(await app.erasureStatus("job-1"), (await app.checkLiveness()).status);
  };

  const output = await execute(app, RunOnceStart, { seat: "Y" }, { threadId: "thread-Y" });

  expect(output.status).toBe(ExecutionStatus.Finished);
  expect(runOnceCall.errors).toEqual([]);
  expect(read).toEqual([[], 0, undefined, expect.any(String)]);
});
