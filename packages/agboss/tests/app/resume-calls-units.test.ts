/**
 * #1614 AC3: `app.resume` is the first phase and then the tree moved as the thread's owner: the owner the thread was
 * created with goes on to the move with the call's own options.
 */
import { describe, expect, it, vi } from "vitest";
import { enqueueResumeOf, resumeOf } from "../../src/app/resume-calls.js";

const pause = { pauseId: "p-1", threadId: "th-1", rootExecutionId: "r-1", tenantId: "acme" };
const answer = { pause, answer: "recorded" };

vi.mock("../../src/app/pause-respondent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/pause-respondent.js")>()),
  pauseOf: vi.fn(() => Promise.resolve(pause)),
}));
vi.mock("../../src/app/external-pause.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/external-pause.js")>()),
  assertNotExternallyPaused: vi.fn(() => Promise.resolve()),
}));
vi.mock("../../src/app/resume.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/resume.js")>()),
  recordAnswer: vi.fn(() => Promise.resolve(answer)),
}));

describe("#1614 AC3: app.resume", () => {
  it("AC3: moves the tree with the call's options and the thread's owner", async () => {
    const output = { status: "finished" };
    const parts = {
      admit: (_request: unknown, checks: () => Promise<unknown>) => checks(),
      accepting: () => undefined,
      pauses: {},
      leases: {},
      ownerOf: vi.fn(() => Promise.resolve("owner-1")),
      moves: { resumed: vi.fn(() => Promise.resolve(output)) },
    };

    const done = await resumeOf(parts as never)(
      { pauseId: "p-1", decision: { approved: true } },
      { tenantId: "acme", ownerId: "someone-else" },
    );

    expect(done).toBe(output);
    expect(parts.ownerOf).toHaveBeenCalledWith("acme", "th-1");
    expect(parts.moves.resumed).toHaveBeenCalledWith(answer, {
      tenantId: "acme",
      ownerId: "owner-1",
    });
  });

  it("AC3: with no options at all the tree is moved as the thread's owner", async () => {
    const parts = {
      admit: (_request: unknown, checks: () => Promise<unknown>) => checks(),
      accepting: () => undefined,
      pauses: {},
      leases: {},
      ownerOf: vi.fn(() => Promise.resolve(undefined)),
      moves: { resumed: vi.fn(() => Promise.resolve({})) },
    };

    await resumeOf(parts as never)({ pauseId: "p-1", decision: {} });

    expect(parts.moves.resumed).toHaveBeenCalledWith(answer, { ownerId: undefined });
  });
});

describe("#1614: app.enqueueResume wakes the workers", () => {
  const partsWith = (warn: () => void) => ({
    admit: (_request: unknown, checks: () => Promise<unknown>) => checks(),
    accepting: () => undefined,
    pauses: {},
    leases: {},
    log: { warn },
  });
  const recorded = {
    pauseId: "p-1",
    rootExecutionId: "r-1",
    threadId: "th-1",
    tenantId: "acme",
    status: "recorded",
  };

  it("once the answer is recorded; a wake that fails is told and the answer stays recorded", async () => {
    const warn = vi.fn();
    const notifyWorkAvailable = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new TypeError("LISTEN connection p-1 lost"));
    const enqueueResume = enqueueResumeOf(
      partsWith(warn) as never,
      {
        notifyWorkAvailable,
      } as never,
    );
    const answered = () => enqueueResume({ pauseId: "p-1", decision: {} }, { tenantId: "acme" });

    expect(await answered()).toEqual(recorded);
    expect(notifyWorkAvailable).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();

    expect(await answered()).toEqual(recorded);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "resume.wake-failed",
      "the answer of execution r-1 is recorded, but waking the workers failed (TypeError): their next sweep continues it",
      { executionId: "r-1", tenantId: "acme" },
    );
  });
});
