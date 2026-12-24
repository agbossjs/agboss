/**
 * #1529: an operator directive's outcome told (`steer-report.ts`) and settled at its tree's end
 * (`steer-end.ts`): the history entry by outcome (the actor only on the recording), the observers' event
 * with no actor and no instruction, the log (a miss a warning), the active span's event; a history store
 * that fails is a warning, never the caller's failure; a directive an agent read is not told missed, and a
 * steer that lands after its tree ended is cleared and refused.
 */
import { trace } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SteerOutcome } from "../../src/core/observability.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { steerReported } from "../../src/app/steer-report.js";
import { assertSteeredLive, missedSteerCleared } from "../../src/app/steer-end.js";
import { leftByChange } from "../../src/core/made-change.js";
import type { PendingSteer } from "../../src/infrastructure/execution-steer.js";
import type { ExecutionEvent } from "../../src/flow/observers/execution-event.js";

// what a miss is told of (`run-events.ts`) is not this file's subject
vi.mock("../../src/app/run-events.js", () => ({
  executionEventAt: (state: { readonly runId: string }) => ({ executionId: state.runId }),
}));

const BASE: ExecutionEvent = {
  executionId: "root-1",
  parentExecutionId: undefined,
  rootExecutionId: "root-1",
  threadId: "thread-1",
  tenantId: "default",
  workflow: { name: "steer-workflow", version: "1.0.0", startedVersion: "1.0.0", configHash: "h" },
};

const TOLD = { tenantId: "default", rootExecutionId: "root-1", steerId: "steer-1" };

function partsOf(history = vi.fn(() => Promise.resolve(true))) {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const seam = { history: { recordSteer: history }, clock: { now: () => new Date(0) }, log };
  const observer = { onExecutionSteered: vi.fn(() => Promise.resolve()) };
  return { seam, observer, log, history };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("#1529: an outcome told", () => {
  it("a recording writes the pending entry with its actor and time; the event and the log carry no actor; the span gets an event", async () => {
    const span = { addEvent: vi.fn(), setAttribute: vi.fn() };
    vi.spyOn(trace, "getActiveSpan").mockReturnValue(span as never);
    const { seam, observer, log, history } = partsOf();

    await steerReported(seam, observer, BASE, {
      ...TOLD,
      outcome: SteerOutcome.Recorded,
      targetAgent: "research-agent",
      actor: { id: "ops-lead" },
    });

    expect(history.mock.calls).toStrictEqual([
      [
        "default",
        "root-1",
        {
          steerId: "steer-1",
          status: "pending",
          targetAgent: "research-agent",
          createdAt: "1970-01-01T00:00:00.000Z",
          actor: { id: "ops-lead" },
        },
      ],
    ]);
    expect(observer.onExecutionSteered.mock.calls).toStrictEqual([
      [
        {
          ...BASE,
          steerId: "steer-1",
          outcome: SteerOutcome.Recorded,
          targetAgent: "research-agent",
        },
      ],
    ]);
    expect(log.info).toHaveBeenCalledWith(
      "steer.recorded",
      "operator directive steer-1 for research-agent: recorded",
      { executionId: "root-1", tenantId: "default" },
    );
    expect(span.addEvent.mock.calls).toStrictEqual([
      [
        "agboss.steer.recorded",
        {
          "agboss.steer.id": "steer-1",
          "agboss.steer.outcome": "recorded",
          "agboss.steer.target_agent": "research-agent",
        },
      ],
    ]);
    expect(span.setAttribute).not.toHaveBeenCalled();
  });

  it("a miss is a warning, its entry settled, its span marked; a consumption names who read it; nothing without a span", async () => {
    const span = { addEvent: vi.fn(), setAttribute: vi.fn() };
    vi.spyOn(trace, "getActiveSpan").mockReturnValue(span as never);
    const { seam, observer, log, history } = partsOf();

    await steerReported(seam, observer, BASE, { ...TOLD, outcome: SteerOutcome.MissedTargetAgent });

    expect(history.mock.calls).toStrictEqual([
      [
        "default",
        "root-1",
        {
          steerId: "steer-1",
          status: "missed-target-agent",
          settledAt: "1970-01-01T00:00:00.000Z",
        },
      ],
    ]);
    expect(observer.onExecutionSteered.mock.calls).toStrictEqual([
      [{ ...BASE, steerId: "steer-1", outcome: SteerOutcome.MissedTargetAgent }],
    ]);
    expect(log.warn).toHaveBeenCalledWith(
      "steer.missed-target-agent",
      "operator directive steer-1 for the next agent was never read: the execution ended without it — it was delivered to no other agent",
      { executionId: "root-1", tenantId: "default" },
    );
    expect(span.addEvent.mock.calls).toStrictEqual([
      [
        "agboss.steer.missed_target_agent",
        { "agboss.steer.id": "steer-1", "agboss.steer.outcome": "missed-target-agent" },
      ],
    ]);
    expect(span.setAttribute).toHaveBeenCalledWith("agboss.steer.outcome", "missed-target-agent");

    const consumed = {
      ...TOLD,
      outcome: SteerOutcome.Consumed,
      targetAgent: "summary-agent",
      consumedBy: "summary-agent",
      consumedByExecutionId: "child-1",
    };
    await steerReported(seam, observer, BASE, consumed);
    expect(history.mock.calls[1]).toStrictEqual([
      "default",
      "root-1",
      {
        steerId: "steer-1",
        status: "consumed",
        targetAgent: "summary-agent",
        settledAt: "1970-01-01T00:00:00.000Z",
        consumedBy: "summary-agent",
        consumedByExecutionId: "child-1",
      },
    ]);
    expect(observer.onExecutionSteered.mock.calls[1]).toStrictEqual([
      {
        ...BASE,
        steerId: "steer-1",
        outcome: SteerOutcome.Consumed,
        targetAgent: "summary-agent",
        consumedBy: "summary-agent",
        consumedByExecutionId: "child-1",
      },
    ]);
    expect(span.addEvent.mock.calls[1]).toStrictEqual([
      "agboss.steer.consumed",
      {
        "agboss.steer.id": "steer-1",
        "agboss.steer.outcome": "consumed",
        "agboss.steer.target_agent": "summary-agent",
        "agboss.steer.consumed_by": "summary-agent",
      },
    ]);
    expect(span.setAttribute).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledWith(
      "steer.consumed",
      "operator directive steer-1 for summary-agent: consumed",
      { executionId: "root-1", tenantId: "default" },
    );

    vi.spyOn(trace, "getActiveSpan").mockReturnValue(undefined);
    await steerReported(seam, undefined, BASE, consumed);
    expect(span.addEvent).toHaveBeenCalledTimes(2);
  });

  it("a recording given no actor keeps none: its entry is the id, the status, the target and the time", async () => {
    const { seam, history } = partsOf();

    await steerReported(seam, undefined, BASE, { ...TOLD, outcome: SteerOutcome.Recorded });

    expect(history.mock.calls).toStrictEqual([
      [
        "default",
        "root-1",
        { steerId: "steer-1", status: "pending", createdAt: "1970-01-01T00:00:00.000Z" },
      ],
    ]);
  });

  it("a history store that fails is a warning: the observers are still told and the call resolves", async () => {
    const { seam, observer, log } = partsOf(vi.fn(() => Promise.reject(new Error("down"))));

    await steerReported(seam, observer, BASE, { ...TOLD, outcome: SteerOutcome.Superseded });

    expect(log.warn).toHaveBeenCalledWith(
      "steer.history-unwritten",
      "the execution history did not take operator directive steer-1 (superseded): its status history keeps who steered",
      { executionId: "root-1", tenantId: "default" },
    );
    expect(observer.onExecutionSteered).toHaveBeenCalledOnce();
  });
});

describe("#1529: a directive at its tree's end", () => {
  const STATE = { runId: "root-1", threadId: "thread-1", tenantId: "default", startedVersion: "1" };

  function depsOf(
    pending: PendingSteer | undefined,
    status: string | null = "answered",
    isCleared = true,
  ) {
    const clearSteer = vi.fn((_tree: unknown, steerId: string) =>
      Promise.resolve(isCleared && pending?.steerId === steerId ? pending : undefined),
    );
    const deps = {
      steering: {
        ...partsOf().seam,
        leases: { pendingSteerOf: () => Promise.resolve(pending), clearSteer },
      },
      turns: {
        findByTenantIdAndRunId: () => Promise.resolve(status === null ? undefined : { status }),
      },
    } as never;
    return { deps, clearSteer };
  }

  it("nothing pending: nothing cleared; a directive an agent claimed is cleared without a miss; and nothing is told", async () => {
    const none = depsOf(undefined);
    await missedSteerCleared(none.deps, STATE);
    expect(none.clearSteer).not.toHaveBeenCalled();

    const claimed = depsOf({
      steerId: "steer-1",
      maskedInstruction: "x",
      createdAt: "t",
      claimKey: "k",
    });
    await missedSteerCleared(claimed.deps, STATE);
    expect(claimed.clearSteer).toHaveBeenCalledWith(
      { tenantId: "default", rootExecutionId: "root-1" },
      "steer-1",
    );

    // another pass cleared it between the read and the clear: that pass told it, this one tells nothing
    const raced = depsOf(
      { steerId: "steer-1", maskedInstruction: "x", createdAt: "t" },
      "answered",
      false,
    );
    await missedSteerCleared(raced.deps, STATE);
    expect(raced.clearSteer).toHaveBeenCalledOnce();
  });

  const UNREAD = { steerId: "steer-1", maskedInstruction: "x", createdAt: "t" };
  const refusalOf = (deps: never, steerId = "steer-1") =>
    assertSteeredLive(deps, STATE, steerId).catch((error: unknown) => error);

  it.each(["answered", null])(
    "a steer that lands after its tree ended (record %s) is cleared unread and refused: no agent read it",
    async (status) => {
      const ended = depsOf(UNREAD, status);

      const refusal = await refusalOf(ended.deps);

      expect(refusal).toStrictEqual(
        new ExecutionError.AlreadyTerminal({
          message:
            'thread "thread-1" ended while it was steered: the directive was delivered to no agent',
        }),
      );
      expect(leftByChange(refusal)).toBe(false);
      expect(ended.clearSteer).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["an agent claimed it", depsOf({ ...UNREAD, claimKey: "k" })],
    ["the tree's end cleared it first", depsOf(undefined)],
    ["the tree's end cleared it between the read and the clear", depsOf(UNREAD, "answered", false)],
    ["another directive took its place", depsOf({ ...UNREAD, steerId: "steer-2" })],
  ])("#1626 L2: %s: the refusal does not say that no agent read it", async (_what, ended) => {
    const refusal = await refusalOf(ended.deps);

    expect(refusal).toStrictEqual(
      new ExecutionError.AlreadyTerminal({
        message:
          'thread "thread-1" ended while it was steered: an agent may have read the directive before',
      }),
    );
    expect(leftByChange(refusal)).toBe(true);
  });

  it("#1626 L2: a record that cannot be read leaves a directive that was recorded", async () => {
    const lost = new ExecutionError.UnknownThread({ message: "gone" });
    const deps = { turns: { findByTenantIdAndRunId: () => Promise.reject(lost) } } as never;

    expect(await refusalOf(deps)).toBe(lost);
    expect(leftByChange(lost)).toBe(true);
  });

  it.each(["running", "paused"])("a steer on a tree that is %s passes", async (status) => {
    const live = depsOf(UNREAD, status);
    await assertSteeredLive(live.deps, STATE, "steer-1");
    expect(live.clearSteer).not.toHaveBeenCalled();
  });
});
