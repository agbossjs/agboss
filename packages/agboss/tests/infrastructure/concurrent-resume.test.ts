/**
 * #265 PR 1 (Q58) and the concurrent resumes of #267 that rest on it: the tree's lease is held by
 * whoever moves the tree, on any instance; a resume records its decision first (`Pending →
 * Resolved`, atomic) and then waits for the lease; the holder takes decisions resolved meanwhile
 * (the drain); a holder frozen past the lease loses it silently and the waiting call goes on.
 */
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { beforeEach, describe, expect } from "vitest";
import { ExecutionLeaseLostError, PauseStatus, type ExecutionOutput } from "../../src/index.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute, answerOf } from "../helpers/flow.js";
import {
  Charge,
  Clerk,
  Hold,
  hooks,
  LeaseApplication,
  OrderWorkflowStart,
  ReceiptDto,
  resetLease,
  seen,
} from "./fixtures/lease.workflow.js";
import type { TestApp } from "../../src/testing/test-app.js";

const approve = { approved: true };
const test = testWith(LeaseApplication, { storage: "listed", instances: 2 });

beforeEach(resetLease);

/** The second instance of the test (`instances: 2`). */
const second = (apps: readonly TestApp[]): TestApp => {
  const [, other] = apps;
  if (other === undefined) throw new Error("the test runs two instances");
  return other;
};

/**
 * When the tree's next pause is saved, the other instance answers it at once — while the holder
 * still holds the lease; the hook returns once that decision is recorded (`Resolved`), so the
 * holder finds it before it lets the tree rest. `answered.call` is the other instance's resume.
 */
function answerNextPauseFrom(other: TestApp): { call: Promise<ExecutionOutput> | undefined } {
  const answered: { call: Promise<ExecutionOutput> | undefined } = { call: undefined };
  hooks.afterSave = async (paused, repository) => {
    const [pending] = paused.run.pending;
    if (answered.call !== undefined || pending === undefined) return;
    const call = other.resume({ pauseId: pending.pauseId, decision: approve });
    call.catch(() => undefined);
    answered.call = call;
    for (let tick = 0; tick < 1_000_000; tick += 1) {
      const stored = await repository.findByTenantIdAndPauseId(
        paused.run.tenantId,
        pending.pauseId,
      );
      if (stored?.status === PauseStatus.Resolved) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error("the other instance never recorded its decision");
  };
  return answered;
}

describe("#265 AC11 / #267 AC12: a tree is moved by one lease holder at a time", () => {
  test("a pause made on one instance is resumed on the other", async ({ app, apps, mockModel }) => {
    mockModel(Clerk).thenReturn(
      callTool(Charge, { text: "10 USD" }),
      replyWith(ReceiptDto, { text: "Charged." }),
    );
    const paused = await execute(app, OrderWorkflowStart, { text: "charge" });

    const resumed = await second(apps).resume(answerOf(paused, approve));

    expect(paused.status).toBe(ExecutionStatus.Paused);
    expect(resumed.output).toEqual({ text: "Charged." });
    expect(seen.charges).toEqual(["10 USD"]);
  });

  test("two resumes of one pause at once: one moves the tree, the other gets PauseError.Closed", async ({
    app,
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(
      callTool(Charge, { text: "10 USD" }),
      replyWith(ReceiptDto, { text: "Charged." }),
    );
    const paused = await execute(app, OrderWorkflowStart, { text: "charge" });

    const [first, double] = await Promise.allSettled([
      app.resume(answerOf(paused, approve)),
      second(apps).resume(answerOf(paused, approve)),
    ]);

    expect(first.status).toBe("fulfilled");
    expect(double.status === "rejected" ? double.reason : double.value).toBeInstanceOf(
      PauseError.Closed,
    );
    expect(seen.charges).toEqual(["10 USD"]);
  });
});

describe("#267 AC12 (Q58): a resume while the tree moves waits; the holder takes its decision", () => {
  test("the holder drains the decision recorded meanwhile; both calls return the tree's output", async ({
    app,
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(
      callTool(Charge, { text: "first" }),
      callTool(Charge, { text: "second" }),
      replyWith(ReceiptDto, { text: "Charged twice." }),
    );
    const paused = await execute(app, OrderWorkflowStart, { text: "charge twice" });
    const answered = answerNextPauseFrom(second(apps));

    const moved = await app.resume(answerOf(paused, approve));
    const waited = await answered.call;

    expect(moved.output).toEqual({ text: "Charged twice." });
    expect(waited?.status).toBe(ExecutionStatus.Finished);
    expect(waited?.output).toEqual({ text: "Charged twice." });
    expect(waited?.executionId).toBe(paused.executionId);
    expect(seen.charges).toEqual(["first", "second"]);
    expect(seen.resumes).toEqual([approve, approve]);
  });
});

describe("#265 AC11 (Q58): a holder frozen past the lease loses it, the waiting call goes on", () => {
  test("its call rejects with ExecutionLeaseLostError, no onError, no failed record; the other finishes the tree", async ({
    app,
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(
      callTool(Charge, { text: "first" }),
      callTool(Charge, { text: "second" }),
      callTool(Hold, { text: "a long job" }),
      replyWith(ReceiptDto, { text: "Done." }),
    );
    const paused = await execute(app, OrderWorkflowStart, { text: "charge, then hold" });
    const answered = answerNextPauseFrom(second(apps));
    const holding = new Promise<void>((resolve) => {
      hooks.holdStarted = resolve;
    });
    const frozen = app.resume(answerOf(paused, approve));
    frozen.catch(() => undefined);
    await holding;

    await clock.advance(seconds(31));

    await expect(frozen).rejects.toBeInstanceOf(ExecutionLeaseLostError);
    const taken = await answered.call;
    expect(taken?.output).toEqual({ text: "Done." });
    expect(seen.holds.map((signal) => signal.aborted)).toEqual([true, false]);
    expect(seen.errors).toEqual([]);
    expect(seen.completed).not.toContain("failed");
    expect(seen.appended).not.toContain("failed");
    expect(seen.charges).toEqual(["first", "second"]);
  });
});

describe("#265 S66 h: a resume's late `running` write never lands over the holder's end", () => {
  test("the holder finishes the tree first: the resume's compare-and-set write does not land, the record stays answered", async ({
    app,
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(
      callTool(Charge, { text: "first" }),
      callTool(Charge, { text: "second" }),
      replyWith(ReceiptDto, { text: "Charged twice." }),
    );
    const paused = await execute(app, OrderWorkflowStart, { text: "charge twice" });
    const answered = answerNextPauseFrom(second(apps));
    const moved = await app.resume(answerOf(paused, approve));
    const waited = await answered.call;
    await clock.advance(seconds(31));

    // The six compare-and-set writes (each rest is one too, #1152) happen in this order by themselves; nothing here waits for it
    // (#1639: a wait for the holder's end sat in the last write, which is the holder's own drain
    // mark, made before it ends the tree, so the wait could never hold and only burned 1000 turns).
    // The last write is the holder's drain mark after its rest: the other resume's mark, made once
    // it holds a pass to run, already landed on that rest (#1187), so the drain's mark finds the
    // record running and does not land. What the test proves: no `running` write lands over a
    // record that moved on, and the tree's end is the last word, `answered`.
    expect(seen.guarded).toEqual([
      { status: "paused", landed: true },
      { status: "running", landed: true },
      { status: "running", landed: false },
      { status: "paused", landed: true },
      { status: "running", landed: true },
      // #1187: the holder's drain marks its record running after its rest, before it takes the
      // other's answer — already running here: the other's first mark landed on that rest
      { status: "running", landed: false },
    ]);
    const [stored] = (await seen.records[0]?.lastTurns(paused.tenantId, paused.threadId, 1)) ?? [];
    expect(stored?.status).toBe("answered");
    expect(moved.output).toEqual({ text: "Charged twice." });
    expect(waited?.output).toEqual({ text: "Charged twice." });
    expect(seen.resumes).toEqual([approve, approve]);
  });
});

describe("#1098: a waiting resume whose answer the holder took, the tree resting at its next pause", () => {
  test("B's take finds the tree at rest, not mid-pass: it reports it paused at the next pause and moves nothing (no recovery pass, no resume event)", async ({
    app,
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(
      callTool(Charge, { text: "first" }),
      callTool(Charge, { text: "second" }),
      callTool(Charge, { text: "third" }),
    );
    const paused = await execute(app, OrderWorkflowStart, { text: "charge three times" });
    // the other instance's writes are told apart by the async context of its call
    const fromOther = new AsyncLocalStorage<true>();
    const other = second(apps);
    const answered = answerNextPauseFrom({
      ...other,
      resume: (...args: Parameters<TestApp["resume"]>) =>
        fromOther.run(true, () => other.resume(...args)),
    });
    const holder = { isDone: false };
    let otherMarks = 0;
    hooks.beforeGuardedWrite = async () => {
      // the other resume's last `running` mark, before its take, lands on the holder's rest at the
      // third pause: its record says `running` while nothing of the tree moves
      if (fromOther.getStore() !== true) return;
      otherMarks += 1;
      if (otherMarks !== 2) return;
      for (let tick = 0; tick < 1000 && !holder.isDone; tick += 1)
        await new Promise((resolve) => setImmediate(resolve));
    };

    const moved = await app.resume(answerOf(paused, approve));
    holder.isDone = true;
    const waited = await answered.call;

    expect(moved.status).toBe(ExecutionStatus.Paused);
    expect(waited?.status).toBe(ExecutionStatus.Paused);
    expect(waited?.pending.map((pause) => pause.pauseId)).toEqual(
      moved.pending.map((pause) => pause.pauseId),
    );
    // two answers taken, by the holder; the waiting resume announced no pass of its own
    expect(seen.resumes).toEqual([approve, approve]);
    expect(seen.charges).toEqual(["first", "second"]);
  });
});
