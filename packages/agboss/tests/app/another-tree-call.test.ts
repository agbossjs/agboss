import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionStatus, RootExecutionQueueRepository } from "../../src/index.js";
import {
  callTool,
  replyWith,
  testWith,
  type TestApp,
  type WorkflowFixtures,
} from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { erasedOn } from "../helpers/erased.js";
import { answerOf, execute } from "../helpers/flow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  AnotherTreeApplication,
  nextOutdated,
  nextResumed,
  SqliteAnotherTreeApplication,
} from "./fixtures/another-tree-call.workflow.js";
import { DraftChangesDto } from "../flow/fixtures/data-dtos.js";
import { ArticleDto } from "../flow/fixtures/dtos.js";
import { ApprovalDto, DraftDto, ResearchDto } from "../flow/fixtures/review-dtos.js";
import * as loop from "../flow/runtime/fixtures/outdating.workflow.js";
import { OwnTreeStart, ownTreeSeen } from "./fixtures/own-tree-call.workflow.js";
import {
  Charge,
  Clerk,
  ReceiptDto,
  resetSeen,
  seen,
  Start,
} from "./fixtures/run-context.workflow.js";

/**
 * #1894: a step calls the application about ANOTHER execution. The call does what it does from outside every step: the
 * pass it starts takes nothing over from the step that asks, and the asking execution goes on.
 */
sqliteFilePerTest();
afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  ownTreeSeen.steps.length = 0;
  ownTreeSeen.call = () => Promise.resolve();
  resetSeen();
  nextOutdated.call = undefined;
  nextResumed.call = undefined;
});

/** What a call answered: its result's status, or the code it was refused with. */
const toldBy = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    (output) => (output as { readonly status?: unknown } | undefined)?.status ?? output,
    (error: unknown) => (error as { readonly code?: unknown }).code ?? String(error),
  );

/** The next calling step runs `call`, once. */
function nextStepCalls(call: (threadId: string) => Promise<unknown>): void {
  ownTreeSeen.call = (threadId) => {
    ownTreeSeen.call = () => Promise.resolve();
    return call(threadId);
  };
}

const booking = (app: TestApp, seat: string) =>
  execute(app, OwnTreeStart, { seat }, { threadId: `thread-${seat}` });

/** The booking of seat X, paused behind its calling step. */
async function pausedBooking(app: TestApp): Promise<void> {
  nextStepCalls((threadId) => app.pause(threadId));
  expect((await booking(app, "X")).status).toBe(ExecutionStatus.Paused);
}

/** An article whose second draft outdates the first, which calls the observer's hook once. */
function article(app: TestApp, mockModel: WorkflowFixtures["mockModel"]) {
  mockModel(loop.LoopResearcherAgent).thenReturn(replyWith(ResearchDto, { facts: "f" }));
  mockModel(loop.LoopWriterAgent).thenReturn(
    replyWith(DraftDto, { text: "1" }),
    replyWith(DraftDto, { text: "2" }),
  );
  mockModel(loop.LoopReviewerAgent).thenReturn(
    replyWith(DraftChangesDto, { changes: "n" }),
    replyWith(ApprovalDto, { reason: "ok" }),
  );
  mockModel(loop.LoopPublisherAgent).thenReturn(replyWith(ArticleDto, { body: "a" }));
  return execute(app, loop.LoopWorkflowStart, { topic: "t" }, { threadId: "article" });
}

/** The booking of seat Y, whose step makes `call`: what the call answered, and how the booking ended. */
async function askedByY(app: TestApp, call: () => Promise<unknown>) {
  let answer: unknown = "not asked";
  nextStepCalls(async () => {
    answer = await toldBy(call());
  });
  const { status } = await booking(app, "Y");
  return { answer, status };
}

/** A root that did not begin, paused in the queue on `threadId` (#1890): how its row stands. */
async function parkedOn(app: TestApp, threadId: string, start: Class, input: object) {
  const queue = app.resolve(RootExecutionQueueRepository);
  // no worker of this process begins it
  vi.spyOn(queue, "claimNextQueued").mockResolvedValue(undefined);
  const { executionId } = await app.enqueue(start, input as never, { threadId });
  expect(await queue.parkByTenantIdAndExecutionId("default", executionId)).toBe(true);
  return async () => (await queue.findByTenantIdAndExecutionId("default", executionId))?.status;
}

for (const [store, application] of [
  ["in memory", AnotherTreeApplication],
  ["on SQLite", SqliteAnotherTreeApplication],
] as const) {
  const test = testWith(application, { storage: "listed" });

  describe(`#1894: a step calls the application about another execution, ${store}`, () => {
    test("an unpause finishes the other execution, and nothing is undone", async ({ app }) => {
      await pausedBooking(app);

      const { answer, status } = await askedByY(app, () => app.unpause("thread-X"));

      expect(answer).toBe(ExecutionStatus.Finished);
      expect(status).toBe(ExecutionStatus.Finished);
      expect(ownTreeSeen.steps.filter((step) => step.startsWith("sent"))).toEqual([
        "sent X",
        "sent Y",
      ]);
      expect(ownTreeSeen.steps).not.toContain("released X");
      expect(ownTreeSeen.steps).not.toContain("released Y");
    });

    test("an approval lets the other execution charge once and finish", async ({
      app,
      mockModel,
    }) => {
      mockModel(Clerk).thenReturn(
        callTool(Charge, { text: "10 USD" }),
        replyWith(ReceiptDto, { text: "Charged." }),
      );
      const waiting = await execute(app, Start, { text: "charge" }, { threadId: "thread-X" });
      expect(waiting.status).toBe(ExecutionStatus.Paused);

      const { answer, status } = await askedByY(app, () =>
        app.resume(answerOf(waiting, { approved: true })),
      );

      expect(answer).toBe(ExecutionStatus.Finished);
      expect(status).toBe(ExecutionStatus.Finished);
      expect(seen.charges.map((charge) => charge.threadId)).toEqual(["thread-X"]);
      expect(seen.payments.map((payment) => payment.threadId)).toEqual(["thread-X"]);
    });

    test("an unpause from a hook outside every step works too", async ({ app, mockModel }) => {
      await pausedBooking(app);
      let answer: unknown = "not asked";
      nextOutdated.call = async () => {
        answer = await toldBy(app.unpause("thread-X"));
      };

      const output = await article(app, mockModel);

      expect(answer).toBe(ExecutionStatus.Finished);
      expect(output.status).toBe(ExecutionStatus.Finished);
      expect(ownTreeSeen.steps).toContain("sent X");
      expect(ownTreeSeen.steps).not.toContain("released X");
    });

    test("a hook outside every step cannot lift the pause of its own execution", async ({
      app,
      mockModel,
    }) => {
      let refusal: unknown = "not asked";
      nextOutdated.call = async (threadId) => {
        await app.pause(threadId);
        refusal = await toldBy(app.unpause(threadId));
      };

      const output = await article(app, mockModel);

      expect(refusal).toBe("pause.own-execution");
      expect(output.status).toBe(ExecutionStatus.Paused);
      expect((await app.unpause("article")).status).toBe(ExecutionStatus.Finished);
    });

    test("a queued root of its own thread that did not begin stays paused (#1890): asked for by a step, and by a step of an execution that one called for", async ({
      app,
    }) => {
      for (const from of ["its step", "an execution it called for"]) {
        let refusal: unknown = "not asked";
        let status: () => Promise<unknown> = () => Promise.resolve("no row");
        const lift = async () => {
          refusal = await toldBy(app.unpause("thread-Y"));
        };

        await askedByY(app, async () => {
          status = await parkedOn(app, "thread-Y", OwnTreeStart, { seat: "Q" });
          if (from === "its step") return lift();
          nextStepCalls(lift);
          return booking(app, "Z");
        });

        expect(refusal, from).toBe("pause.own-execution");
        expect(await status(), from).toBe("paused");
      }
    });

    test("a queued root of its own thread that did not begin stays paused (#1890): asked for by a hook outside every step", async ({
      app,
      mockModel,
    }) => {
      let refusal: unknown = "not asked";
      let status: () => Promise<unknown> = () => Promise.resolve("no row");
      nextOutdated.call = async (threadId) => {
        status = await parkedOn(app, threadId, loop.LoopWorkflowStart, { topic: "q" });
        refusal = await toldBy(app.unpause(threadId));
      };

      await article(app, mockModel);

      expect(refusal).toBe("pause.own-execution");
      expect(await status()).toBe("paused");
    });

    // the hook's pause waits for the step in hand: the booking has only that one left, the checkout has more
    for (const [command, given, rest] of [
      ["an unpause", "pause", ExecutionStatus.Finished],
      ["an approval", "approval", ExecutionStatus.Paused],
    ] as const)
      test(`a hook told of ${command} cannot lift a pause of the execution that resumes`, async ({
        app,
        mockModel,
      }) => {
        let refusal: unknown = "not asked";
        nextResumed.call = async (threadId) => {
          await app.pause(threadId);
          refusal = await toldBy(app.unpause(threadId));
        };
        let output;
        if (given === "pause") {
          await pausedBooking(app);
          output = await app.unpause("thread-X");
        } else {
          mockModel(Clerk).thenReturn(
            callTool(Charge, { text: "10 USD" }),
            replyWith(ReceiptDto, { text: "Charged." }),
          );
          const waiting = await execute(app, Start, { text: "charge" }, { threadId: "thread-X" });
          output = await app.resume(answerOf(waiting, { approved: true }));
        }

        expect(refusal).toBe("pause.own-execution");
        expect(output.status).toBe(rest);
        if (rest === ExecutionStatus.Paused)
          expect((await app.unpause("thread-X")).status).toBe(ExecutionStatus.Finished);
      });

    test("a new execution runs to its end on its own", async ({ app }) => {
      const { answer, status } = await askedByY(app, () => booking(app, "X"));

      expect(answer).toBe(ExecutionStatus.Finished);
      expect(status).toBe(ExecutionStatus.Finished);
      expect(ownTreeSeen.steps.filter((step) => step.startsWith("sent"))).toEqual([
        "sent X",
        "sent Y",
      ]);
    });

    test("a cancel undoes the other execution once, and only that one", async ({ app }) => {
      await pausedBooking(app);

      const { answer, status } = await askedByY(app, () => app.cancel("thread-X"));

      expect(answer).toEqual({ cancelled: true, isUndoPending: false });
      expect(status).toBe(ExecutionStatus.Finished);
      expect(ownTreeSeen.steps.filter((step) => step.startsWith("released"))).toEqual([
        "released X",
      ]);
    });

    test("a directive that also lifts the pause finishes the other execution", async ({ app }) => {
      await pausedBooking(app);

      const { status } = await askedByY(app, () =>
        app.steer("thread-X", { actor: { id: "op-1" }, instruction: "go on", unpause: true }),
      );

      expect(status).toBe(ExecutionStatus.Finished);
      expect(ownTreeSeen.steps).toContain("sent X");
      expect(ownTreeSeen.steps).not.toContain("released X");
    });

    for (const place of ["outside every step", "inside a step"])
      test(`an enqueued execution runs to its end, asked for ${place}`, async ({ app, clock }) => {
        const enqueue = () =>
          app.enqueue(OwnTreeStart, { seat: "X" } as never, { threadId: "thread-X" });

        if (place === "inside a step")
          expect((await askedByY(app, enqueue)).status).toBe(ExecutionStatus.Finished);
        else await enqueue();

        await vi.waitFor(async () => {
          await clock.advance(seconds(5));
          expect((await app.getStatusHistory("thread-X")).at(-1)?.toStatus).toBe(
            ExecutionStatus.Finished,
          );
        }, 8000);
        expect(ownTreeSeen.steps.filter((step) => step === "sent X")).toHaveLength(1);
      });

    test("a dry run of a new execution keeps nothing of it", async ({ app }) => {
      let result: unknown;
      const { status } = await askedByY(app, async () => {
        const dry = { threadId: "thread-X" };
        result = await app.simulate(OwnTreeStart, { seat: "X" } as never, dry);
      });

      expect(result).toMatchObject({ status: "finished", simulation: { dryRun: true } });
      expect(status).toBe(ExecutionStatus.Finished);
      expect(await toldBy(app.getStatusHistory("thread-X"))).toEqual([]);
      expect(await toldBy(app.getStatusHistory("thread-Y"))).not.toEqual([]);
    });

    test("a fork of an ended execution is a dry run, the calling one goes on", async ({ app }) => {
      const { executionId } = await booking(app, "X");
      let result: unknown;

      const { status } = await askedByY(app, async () => {
        result = await app.fork({ executionId, fromStep: "send-ticket-action" });
      });

      expect(result).toMatchObject({ status: "finished", simulation: { dryRun: true } });
      expect(status).toBe(ExecutionStatus.Finished);
    });

    test("a new execution asked for inside a dry run is a dry run too", async ({ app }) => {
      let answer: unknown;
      nextStepCalls(async () => {
        answer = await toldBy(booking(app, "X"));
      });

      await app.simulate(OwnTreeStart, { seat: "Y" } as never, { threadId: "thread-Y" });

      expect(answer).toBe(ExecutionStatus.Finished);
      expect(await toldBy(app.getStatusHistory("thread-X"))).toEqual([]);
    });

    test("an erasure of an owner ends and undoes that owner's execution alone", async ({ app }) => {
      const owned = { threadId: "thread-X", ownerId: "ann" };
      nextStepCalls((threadId) => app.pause(threadId, { ownerId: "ann" }));
      const paused = await execute(app, OwnTreeStart, { seat: "X" }, owned);
      expect(paused.status).toBe(ExecutionStatus.Paused);

      const { status } = await askedByY(app, () => erasedOn(app, { ownerId: "ann" }));

      expect(status).toBe(ExecutionStatus.Finished);
      expect(ownTreeSeen.steps.filter((step) => step.startsWith("released"))).toEqual([
        "released X",
      ]);
    });

    test("a stop of the asking execution does not reach the one it asked for", async ({ app }) => {
      let answer: unknown;
      nextStepCalls(async (threadId) => {
        nextStepCalls(() => app.stop(threadId));
        answer = await toldBy(booking(app, "X"));
      });

      const output = await booking(app, "Y");

      expect(answer).toBe(ExecutionStatus.Finished);
      expect(output.status).toBe(ExecutionStatus.Stopped);
      expect(ownTreeSeen.steps).toContain("sent X");
      expect(ownTreeSeen.steps).not.toContain("sent Y");
    });

    test("a step of an execution it waits for cannot lift its pause", async ({ app }) => {
      let refusal: unknown;
      nextStepCalls(async (threadId) => {
        nextStepCalls(async () => {
          refusal = await toldBy(app.unpause(threadId));
        });
        await app.pause(threadId);
        await booking(app, "B");
      });

      const output = await booking(app, "A");

      expect(refusal).toBe("pause.own-execution");
      expect(output.status).toBe(ExecutionStatus.Paused);
      expect(ownTreeSeen.steps).toContain("sent B");
      expect((await app.unpause("thread-A")).status).toBe(ExecutionStatus.Finished);
      expect(ownTreeSeen.steps).not.toContain("released A");
    });

    for (const mode of [InterruptMode.AfterStep, InterruptMode.Immediate])
      test(`work an ended step left lifts the pause (${mode}) of its own execution`, async ({
        app,
      }) => {
        let isParked: () => void = () => undefined;
        const parked = new Promise<void>((resolve) => (isParked = resolve));
        let late: Promise<unknown> = Promise.resolve("not asked");
        nextStepCalls(async (threadId) => {
          late = parked.then(() => toldBy(app.unpause(threadId)));
          await app.pause(threadId, { mode });
        });
        expect((await booking(app, "X")).status).toBe(ExecutionStatus.Paused);

        isParked();

        expect(await late).toBe(ExecutionStatus.Finished);
        expect(ownTreeSeen.steps.filter((step) => step === "sent X")).toHaveLength(1);
        expect(ownTreeSeen.steps).not.toContain("released X");
      });
  });
}
