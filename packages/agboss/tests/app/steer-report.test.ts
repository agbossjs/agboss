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
import type { PendingSteer } from "../../src/infrastructure/execution-steer.js";
import type { ExecutionEvent } from "../../src/flow/observers/execution-event.js";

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

    expect(history).toHaveBeenCalledWith("default", "root-1", {
      steerId: "steer-1",
      status: "pending",
      targetAgent: "research-agent",
      createdAt: "1970-01-01T00:00:00.000Z",
      actor: { id: "ops-lead" },
    });
    expect(observer.onExecutionSteered).toHaveBeenCalledWith({
      ...BASE,
      steerId: "steer-1",
      outcome: SteerOutcome.Recorded,
      targetAgent: "research-agent",
    });
    expect(log.info).toHaveBeenCalledWith(
      "steer.recorded",
      "operator directive steer-1 for research-agent: recorded",
      { executionId: "root-1", tenantId: "default" },
    );
    expect(span.addEvent).toHaveBeenCalledWith("agboss.steer.recorded", {
      "agboss.steer.id": "steer-1",
      "agboss.steer.outcome": "recorded",
      "agboss.steer.target_agent": "research-agent",
    });
    expect(span.setAttribute).not.toHaveBeenCalled();
  });

  it("a miss is a warning, its entry settled, its span marked; a consumption names who read it; nothing without a span", async () => {
    const span = { addEvent: vi.fn(), setAttribute: vi.fn() };
    vi.spyOn(trace, "getActiveSpan").mockReturnValue(span as never);
    const { seam, observer, log, history } = partsOf();

    await steerReported(seam, observer, BASE, { ...TOLD, outcome: SteerOutcome.MissedTargetAgent });

    expect(history).toHaveBeenCalledWith("default", "root-1", {
      steerId: "steer-1",
      status: "missed-target-agent",
      settledAt: "1970-01-01T00:00:00.000Z",
    });
    expect(log.warn).toHaveBeenCalledWith(
      "steer.missed-target-agent",
      expect.stringContaining("operator directive steer-1 for the next agent was never read"),
      { executionId: "root-1", tenantId: "default" },
    );
    expect(span.addEvent).toHaveBeenCalledWith(
      "agboss.steer.missed_target_agent",
      expect.objectContaining({ "agboss.steer.outcome": "missed-target-agent" }),
    );
    expect(span.setAttribute).toHaveBeenCalledWith("agboss.steer.outcome", "missed-target-agent");

    vi.spyOn(trace, "getActiveSpan").mockReturnValue(undefined);
    await steerReported(seam, undefined, BASE, {
      ...TOLD,
      outcome: SteerOutcome.Consumed,
      consumedBy: "summary-agent",
      consumedByExecutionId: "child-1",
    });
    expect(history).toHaveBeenLastCalledWith("default", "root-1", {
      steerId: "steer-1",
      status: "consumed",
      settledAt: "1970-01-01T00:00:00.000Z",
      consumedBy: "summary-agent",
      consumedByExecutionId: "child-1",
    });
  });

  it("a history store that fails is a warning: the observers are still told and the call resolves", async () => {
    const { seam, observer, log } = partsOf(vi.fn(() => Promise.reject(new Error("down"))));

    await steerReported(seam, observer, BASE, { ...TOLD, outcome: SteerOutcome.Superseded });

    expect(log.warn).toHaveBeenCalledWith(
      "steer.history-unwritten",
      expect.stringContaining("steer-1 (superseded)"),
      { executionId: "root-1", tenantId: "default" },
    );
    expect(observer.onExecutionSteered).toHaveBeenCalledOnce();
  });
});

describe("#1529: a directive at its tree's end", () => {
  const STATE = { runId: "root-1", threadId: "thread-1", tenantId: "default", startedVersion: "1" };

  function depsOf(pending: PendingSteer | undefined, status = "answered") {
    const clearSteer = vi.fn((_tree: unknown, steerId: string) =>
      Promise.resolve(pending?.steerId === steerId ? pending : undefined),
    );
    const deps = {
      steering: { leases: { pendingSteerOf: () => Promise.resolve(pending), clearSteer } },
      turns: { findByTenantIdAndRunId: () => Promise.resolve({ status }) },
    } as never;
    return { deps, clearSteer };
  }

  it("nothing pending: nothing cleared; a directive an agent claimed is cleared without a miss; an app without steering reads nothing", async () => {
    const none = depsOf(undefined);
    expect(await missedSteerCleared(none.deps, STATE)).toBe(false);
    expect(none.clearSteer).not.toHaveBeenCalled();

    const claimed = depsOf({
      steerId: "steer-1",
      maskedInstruction: "x",
      createdAt: "t",
      claimKey: "k",
    });
    expect(await missedSteerCleared(claimed.deps, STATE)).toBe(true);
    expect(claimed.clearSteer).toHaveBeenCalledWith(
      { tenantId: "default", rootExecutionId: "root-1" },
      "steer-1",
    );
    expect(await missedSteerCleared({} as never, STATE)).toBe(false);
  });

  it("a steer that lands after its tree ended is cleared and refused; one on a live tree passes", async () => {
    const pending = { steerId: "steer-1", maskedInstruction: "x", createdAt: "t", claimKey: "k" };
    const ended = depsOf(pending, "answered");
    await expect(assertSteeredLive(ended.deps, STATE)).rejects.toBeInstanceOf(
      ExecutionError.AlreadyTerminal,
    );
    expect(ended.clearSteer).toHaveBeenCalledOnce();

    for (const status of ["running", "paused"]) {
      const live = depsOf(pending, status);
      await assertSteeredLive(live.deps, STATE);
      expect(live.clearSteer).not.toHaveBeenCalled();
    }
  });
});
