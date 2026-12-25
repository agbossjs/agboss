/**
 * #1341: `onInterrupted` cleanups for branches dropped by their join (all 8 contract cases,
 * plus zero-overhead when no cleanup is registered and deadlock avoidance).
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { InterruptMode, InterruptReason } from "../../src/app/interrupt-types.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { ExecutionPausedError, ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import { StepError } from "../../src/core/error-families/step-errors.js";
import { interruptCleanups, interruptReasonOf } from "../../src/flow/context/interrupt-cleanup.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { stepCoordinatesOf } from "../../src/graph/step-coordinates.js";
import { interruptedOf } from "../../src/flow/context/frame-interrupt.js";
import { giveUp, givenUpEnd } from "../../src/flow/runtime/given-up.js";
import { callTool, decideWith, TestConcurrency, testWith } from "../../src/testing/index.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import {
  AgentQuorumSibFinish,
  AgentQuorumSibStart,
  DroppedBranchCleanupApplication,
  FailFastSibFinish,
  FailFastSibStart,
  NormalQuorumSibFinish,
  NormalQuorumSibStart,
  QuorumDeadlineSibFinish,
  QuorumDeadlineSibStart,
  QuorumRaceSibFinish,
  QuorumRaceSibStart,
  resetSibSeen,
  SibHeldAgent,
  SibHeldTool,
  SibNormalArbiter,
  sibSeen,
  TimedQuorumSibFinish,
  TimedQuorumSibStart,
} from "./fixtures/dropped-branch-cleanup.workflow.js";

const test = testWith(DroppedBranchCleanupApplication, { concurrency: TestConcurrency.Real });
const JOB = { id: "job-1" };

beforeEach(() => {
  resetSibSeen();
});

const has = (entry: string): boolean => sibSeen.log.includes(entry);

describe("#1341: dropped-branch onInterrupted cleanups", () => {
  test("1. failing join (FailFast): dropped sibling cleanups run LIFO with 'dropped' before JoinFailed undos and .onError", async ({
    app,
  }) => {
    await app.ready();
    const run = execute(app, FailFastSibStart, JOB);
    await sibSeen.branchBegun;
    await until(() => has("holder:finished"), "resource holder finishes");
    sibSeen.releaseOther();

    const result = await run;

    expect(result).toFinishWith(FailFastSibFinish, { summary: "recovered" });
    const c2Start = sibSeen.log.indexOf("slow:cleanup2:start:dropped");
    const c2Done = sibSeen.log.indexOf("slow:cleanup2:done:dropped");
    const c1 = sibSeen.log.indexOf("slow:cleanup1:dropped");
    const undo = sibSeen.log.indexOf("undo:JoinFailed");
    const onError = sibSeen.log.indexOf("onError:started");

    expect(c2Start).toBeGreaterThan(-1);
    expect(c2Done).toBeGreaterThan(c2Start);
    expect(c1).toBeGreaterThan(c2Done);
    expect(undo).toBeGreaterThan(c1);
    expect(onError).toBeGreaterThan(undo);
  });

  test("2. succeeded quorum / race: loser cleanups run LIFO with 'dropped' before next step and before execute resolves", async ({
    app,
  }) => {
    await app.ready();
    const run = execute(app, QuorumRaceSibStart, JOB);
    await sibSeen.branchBegun;
    sibSeen.releaseOther();

    const result = await run;

    expect(result).toFinishWith(QuorumRaceSibFinish, { summary: "fast" });
    const c2Start = sibSeen.log.indexOf("slow:cleanup2:start:dropped");
    const c2Done = sibSeen.log.indexOf("slow:cleanup2:done:dropped");
    const c1 = sibSeen.log.indexOf("slow:cleanup1:dropped");
    const after = sibSeen.log.indexOf("afterQuorum:started");

    expect(c2Start).toBeGreaterThan(-1);
    expect(c2Done).toBeGreaterThan(c2Start);
    expect(c1).toBeGreaterThan(c2Done);
    expect(after).toBeGreaterThan(c1);
  });

  test("3. quorum deadline: in-flight branches run cleanups with 'dropped' before QuorumNotReached undos and .onError", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const run = execute(app, QuorumDeadlineSibStart, JOB);
    await sibSeen.branchBegun;
    await until(() => has("holder:finished"), "resource holder finishes");
    await clock.advance(seconds(4));

    const result = await run;

    expect(result).toFinishWith(QuorumDeadlineSibFinish, { summary: "deadline" });
    const c2Start = sibSeen.log.indexOf("slow:cleanup2:start:dropped");
    const c1 = sibSeen.log.indexOf("slow:cleanup1:dropped");
    const undo = sibSeen.log.indexOf("undo:JoinFailed");
    const handler = sibSeen.log.indexOf("quorumNotReached:started");

    expect(c2Start).toBeGreaterThan(-1);
    expect(c1).toBeGreaterThan(c2Start);
    expect(undo).toBeGreaterThan(c1);
    expect(handler).toBeGreaterThan(undo);
  });

  test("4a. precedence (unit): execution-level reasons and TimedOut win over Dropped even when giveUp aborted first", () => {
    const cases: readonly (readonly [string, unknown, InterruptReason])[] = [
      ["cancel", new ExecutionCancelledError({ message: "cancel" }), InterruptReason.Cancelled],
      ["stop", new ExecutionStoppedError({ message: "stop" }), InterruptReason.Stopped],
      ["pause", new ExecutionPausedError({ message: "pause" }), InterruptReason.Paused],
      [
        "hand-over",
        new ExecutionLeaseLostError({ rootExecutionId: "r-1" }),
        InterruptReason.HandedOver,
      ],
    ];
    for (const [, reason, expected] of cases) {
      const drop = new AbortController();
      const outer = new AbortController();
      giveUp(drop);
      outer.abort(reason);
      const combined = AbortSignal.any([outer.signal, drop.signal]);

      expect(interruptReasonOf(undefined, combined, [outer.signal])).toBe(expected);
      expect(
        interruptReasonOf(new DOMException("aborted", "AbortError"), combined, [outer.signal]),
      ).toBe(expected);
    }

    // Timeout error thrown while giveUp already aborted signal
    const drop = new AbortController();
    giveUp(drop);
    const timeoutErr = new DOMException("timed out", "TimeoutError");
    expect(interruptReasonOf(timeoutErr, drop.signal)).toBe(InterruptReason.TimedOut);
    const actionTimeoutErr = new StepError.ActionOutcomeUnknown({
      ...stepCoordinatesOf("a", ComponentKind.Action),
      action: "a",
      timeout: seconds(1),
      message: "timed out",
    });
    expect(interruptReasonOf(actionTimeoutErr, drop.signal)).toBe(InterruptReason.TimedOut);

    // Given-up ExecutionCancelledError (e.g. from remote child watch) reports Dropped
    expect(interruptReasonOf(givenUpEnd("c-1"), drop.signal)).toBe(InterruptReason.Dropped);
  });

  test("4b. precedence (integration): app.cancel / app.stop / app.pause on a running branch report their reason, never 'dropped'", async ({
    app,
  }) => {
    const controls = [
      ["t-cancel", () => app.cancel("t-cancel"), ExecutionStatus.Cancelled, "cancelled"],
      [
        "t-stop",
        () => app.stop("t-stop", { mode: InterruptMode.Immediate }),
        ExecutionStatus.Stopped,
        "stopped",
      ],
      [
        "t-pause",
        () => app.pause("t-pause", { mode: InterruptMode.Immediate }),
        ExecutionStatus.Paused,
        "paused",
      ],
    ] as const;

    await app.ready();
    for (const [threadId, fire, expectedStatus, expectedReason] of controls) {
      resetSibSeen();
      const run = execute(app, QuorumRaceSibStart, JOB, { threadId });
      await sibSeen.branchBegun;
      await fire();
      sibSeen.releaseOther();
      const result = await run;

      expect(result.status).toBe(expectedStatus);
      expect(sibSeen.log.some((entry) => entry.endsWith(`:${expectedReason}`))).toBe(true);
      expect(sibSeen.log.some((entry) => entry.includes(":dropped"))).toBe(false);
    }
  });

  test("4c. precedence (integration): step's own timeout reports 'timed-out', never 'dropped'", async ({
    app,
    clock,
  }) => {
    await app.ready();
    const run = execute(app, TimedQuorumSibStart, JOB);
    await sibSeen.branchBegun;
    await clock.advance(seconds(2));
    await until(() => has("timed:cleanup:timed-out"), "timeout cleanup runs");
    sibSeen.releaseOther();

    const result = await run;

    expect(result).toFinishWith(TimedQuorumSibFinish, { summary: "timed" });
    expect(sibSeen.log).toContain("timed:cleanup:timed-out");
    expect(sibSeen.log.some((entry) => entry.includes(":dropped"))).toBe(false);
  });

  test("5a. cleanup timeout bound: hanging cleanup stops remaining cleanups at shutdownTimeout and lets failing join proceed", async ({
    app,
    clock,
  }) => {
    sibSeen.mode = "hang";
    await app.ready();
    const run = execute(app, FailFastSibStart, JOB);
    await sibSeen.branchBegun;
    await until(() => has("holder:finished"), "resource holder finishes");
    sibSeen.releaseOther();
    await until(() => has("slow:cleanup2:start:dropped"), "hanging cleanup started");

    let settled = false;
    void run.finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);

    await clock.advance(seconds(8));
    const result = await run;

    expect(result).toFinishWith(FailFastSibFinish, { summary: "recovered" });
    expect(sibSeen.log).toContain("slow:cleanup2:start:dropped");
    expect(sibSeen.log).not.toContain("slow:cleanup1:dropped");
    expect(sibSeen.log).toContain("undo:JoinFailed");
    expect(sibSeen.log).toContain("onError:started");
    expect(sibSeen.errors.some((line) => line.startsWith("dropped:"))).toBe(true);
  });

  test("5b. no deadlock when a dropped branch's cleanup awaits something from the join", async ({
    app,
    clock,
  }) => {
    sibSeen.mode = "await-join";
    await app.ready();
    const run = execute(app, QuorumRaceSibStart, JOB);
    await sibSeen.branchBegun;
    sibSeen.releaseOther();
    await until(() => has("slow:cleanup2:start:dropped"), "cleanup awaits join gate");

    await clock.advance(seconds(8));
    const result = await run;

    expect(result).toFinishWith(QuorumRaceSibFinish, { summary: "fast" });
    expect(sibSeen.log).toContain("afterQuorum:started");
    expect(sibSeen.errors.some((line) => line.startsWith("dropped:"))).toBe(true);
  });

  test("6. cleanup error isolation: throwing cleanup reports to onInterruptCleanupError, runs remaining LIFO cleanups, does not fail quorum", async ({
    app,
  }) => {
    sibSeen.mode = "throw-first";
    await app.ready();
    const run = execute(app, QuorumRaceSibStart, JOB);
    await sibSeen.branchBegun;
    sibSeen.releaseOther();

    const result = await run;

    expect(result).toFinishWith(QuorumRaceSibFinish, { summary: "fast" });
    expect(sibSeen.log).toContain("slow:cleanup2:start:dropped");
    expect(sibSeen.log).toContain("slow:cleanup1:dropped");
    expect(sibSeen.log).toContain("afterQuorum:started");
    expect(sibSeen.errors).toEqual(["dropped:slow cleanup2 boom"]);
  });

  test("7. normal branch completion: branch that returned normally before quorum decided does NOT run onInterrupted cleanups even when excluded", async ({
    app,
    mockModel,
  }) => {
    mockModel(SibNormalArbiter).thenReturn(
      decideWith({ counts: 0.1 }),
      decideWith({ counts: 0.9 }),
    );
    await app.ready();
    const run = execute(app, NormalQuorumSibStart, JOB);
    await until(() => has("normal:finished"), "normal branch finishes");
    sibSeen.releaseOther();

    const result = await run;

    expect(result).toFinishWith(NormalQuorumSibFinish, { summary: "fast" });
    expect(sibSeen.log.some((entry) => entry.startsWith("normal:cleanup"))).toBe(false);
  });

  test("8. nested tool-call cleanup: @Agent branch dropped by its join runs its in-flight tool call's cleanup with 'dropped'", async ({
    app,
    mockModel,
  }) => {
    mockModel(SibHeldAgent).thenReturn(callTool(SibHeldTool, JOB));
    await app.ready();
    const run = execute(app, AgentQuorumSibStart, JOB);
    await sibSeen.toolBegun;
    sibSeen.releaseOther();

    const result = await run;

    expect(result).toFinishWith(AgentQuorumSibFinish, { summary: "fast" });
    const toolCleanup = sibSeen.log.indexOf("tool:cleanup:dropped");
    const after = sibSeen.log.indexOf("afterAgentJoin:started");
    expect(toolCleanup).toBeGreaterThan(-1);
    expect(after).toBeGreaterThan(toolCleanup);
  });

  test("zero overhead: dropped branch with no cleanup registered calls sleep zero times", async ({
    app,
    clock,
  }) => {
    // unit: interruptedOf skips bound.sleep completely when no cleanup is registered
    const sleep = vi.fn(() => Promise.resolve());
    const drop = new AbortController();
    giveUp(drop);
    const interrupted = interruptedOf(
      interruptCleanups(),
      { interruptBound: { timeout: 7000, sleep } },
      drop.signal,
    );
    await interrupted();
    expect(sleep).toHaveBeenCalledTimes(0);

    // integration: real dropped branch with no cleanups never schedules shutdownTimeout (7000 ms)
    sibSeen.registerCleanups = false;
    const sleepSpy = vi.spyOn(clock, "sleep");
    await app.ready();
    const run = execute(app, QuorumRaceSibStart, JOB);
    await sibSeen.branchBegun;
    const beforeAbort = sleepSpy.mock.calls.length;
    sibSeen.releaseOther();

    const result = await run;

    expect(result).toFinishWith(QuorumRaceSibFinish, { summary: "fast" });
    const cleanupSleeps = sleepSpy.mock.calls
      .slice(beforeAbort)
      .filter(([delay]) => delay === seconds(7));
    expect(cleanupSleeps).toHaveLength(0);
  });
});
