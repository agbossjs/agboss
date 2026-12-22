/**
 * #1614 AC3: the first phase of `app.resume` and `app.enqueueResume`, on fakes: its order — the app is taking calls, the callers
 * are checked, the answer is well formed, the pause is the tenant's — and what a refusal is observed as.
 */
import { describe, expect, it, vi } from "vitest";
import { firstPhaseOf } from "../../src/app/resume-calls.js";
import { ApplicationStoppingError } from "../../src/core/errors.js";
import { ExecutionOperation } from "../../src/core/observability.js";

const pause = { pauseId: "p-1", threadId: "th-1", rootExecutionId: "r-1", tenantId: "acme" };

function parts(over: { accepting?: () => void; hold?: object } = {}) {
  const admit = vi.fn((_request: unknown, checks: () => Promise<unknown>) => checks());
  return {
    admit,
    accepting: vi.fn(over.accepting ?? (() => undefined)),
    pauses: { findByTenantIdAndPauseId: vi.fn(() => Promise.resolve(pause)) },
    leases: { pauseOf: vi.fn(() => Promise.resolve({ hold: over.hold })) },
  };
}

describe("#1614 AC3: the first phase of a resume", () => {
  it("AC3: observes its two checks as its operation, the tenant, and — once the pause is known — its thread", async () => {
    const made = parts({ hold: {} });

    await expect(
      firstPhaseOf(
        made as never,
        { pauseId: "p-1", decision: { approved: true } },
        { tenantId: "acme" },
        ExecutionOperation.EnqueueResume,
      ),
    ).rejects.toMatchObject({ code: expect.stringContaining("held") as unknown });

    expect(made.admit.mock.calls.map(([request]) => request)).toEqual([
      { operation: "enqueue-resume", tenantId: "acme" },
      { operation: "enqueue-resume", tenantId: "acme", threadId: "th-1" },
    ]);
    expect(made.pauses.findByTenantIdAndPauseId).toHaveBeenCalledWith("acme", "p-1");
  });

  it("AC3: takes the default tenant when the call names none", async () => {
    const made = parts({ hold: {} });

    await firstPhaseOf(
      made as never,
      { pauseId: "p-1", decision: {} },
      {},
      ExecutionOperation.Resume,
    ).catch(() => undefined);

    expect(made.admit.mock.calls[0]?.[0]).toEqual({ operation: "resume", tenantId: "default" });
  });

  it("AC3: an app that is closing refuses before the callers, the answer or the pause are looked at", async () => {
    const closing = new ApplicationStoppingError({ message: "closing" });
    const made = parts({
      accepting: () => {
        throw closing;
      },
    });

    await expect(
      firstPhaseOf(
        made as never,
        { pauseId: "p-1", reply: "yes", decision: {} } as never,
        { ownerId: "x\uD800" },
        ExecutionOperation.Resume,
      ),
    ).rejects.toBe(closing);

    expect(made.pauses.findByTenantIdAndPauseId).not.toHaveBeenCalled();
  });

  it("AC3: a caller that is no key's text is refused naming ResumeOptions, before the pause is looked up", async () => {
    const made = parts();

    const refused = await firstPhaseOf(
      made as never,
      { pauseId: "p-1", decision: {} },
      { ownerId: "x\uD800" },
      ExecutionOperation.Resume,
    ).catch((error: unknown) => error);

    expect((refused as Error).message).toContain("ResumeOptions");
    expect(made.pauses.findByTenantIdAndPauseId).not.toHaveBeenCalled();
  });

  it("AC3: an answer that is both a decision and a reply is refused naming ResumeRequest, before the pause is looked up", async () => {
    const made = parts();

    const refused = await firstPhaseOf(
      made as never,
      { pauseId: "p-1", decision: {}, reply: "yes" } as never,
      {},
      ExecutionOperation.Resume,
    ).catch((error: unknown) => error);

    expect((refused as Error).message).toContain("ResumeRequest");
    expect(made.pauses.findByTenantIdAndPauseId).not.toHaveBeenCalled();
  });
});
