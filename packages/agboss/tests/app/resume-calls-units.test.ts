/**
 * #1614 AC3: `app.resume` is the first phase and then the tree moved as the thread's owner: the owner the thread was
 * created with goes on to the move with the call's own options.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { onAnswerRecorded } from "../../src/app/answer-recorded.js";
import { recordAnswer } from "../../src/app/resume.js";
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

describe("#1614: who continues an answered tree", () => {
  const partsOf = () => ({
    admit: (_request: unknown, checks: () => Promise<unknown>) => checks(),
    accepting: () => undefined,
    pauses: {},
    leases: {},
    ownerOf: () => Promise.resolve(undefined),
    moves: { resumed: vi.fn(() => Promise.resolve({})) },
  });
  const request = { pauseId: "p-1", decision: {} };
  const call = { tenantId: "acme" };

  beforeEach(() => {
    vi.mocked(recordAnswer).mockClear();
  });

  it("app.enqueueResume records the answer for the workers, says so, and moves nothing", async () => {
    const parts = partsOf();

    expect(await enqueueResumeOf(parts as never)(request, call)).toEqual({
      pauseId: "p-1",
      rootExecutionId: "r-1",
      threadId: "th-1",
      tenantId: "acme",
      status: "recorded",
    });

    expect(vi.mocked(recordAnswer).mock.calls[0]?.[0]).toMatchObject({ isForWorkers: true });
    expect(parts.moves.resumed).not.toHaveBeenCalled();
  });

  it("app.resume records it for nobody else: the caller moves the tree", async () => {
    const parts = partsOf();

    await resumeOf(parts as never)(request, call);

    expect(vi.mocked(recordAnswer).mock.calls[0]?.[0].isForWorkers).toBeUndefined();
    expect(parts.moves.resumed).toHaveBeenCalledOnce();
  });
});

describe("#1609: who hears that an answer is recorded", () => {
  const partsOf = (moved: () => Promise<unknown>) => ({
    admit: (_request: unknown, checks: () => Promise<unknown>) => checks(),
    accepting: () => undefined,
    pauses: {},
    leases: {},
    ownerOf: () => Promise.resolve(undefined),
    moves: { resumed: moved },
  });

  it("is told once it is, before the tree moves; another request's listener is not", async () => {
    const order: string[] = [];
    const request = { pauseId: "p-1", decision: {} };
    onAnswerRecorded(request, () => order.push("recorded"));
    onAnswerRecorded({ ...request }, () => order.push("another's"));

    await resumeOf(
      partsOf(() => {
        order.push("moved");
        return Promise.resolve({});
      }) as never,
    )(request);

    expect(order).toEqual(["recorded", "moved"]);
  });

  it("is told nothing of an answer that was refused", async () => {
    const told = vi.fn();
    const request = { pauseId: "p-1", decision: {} };
    onAnswerRecorded(request, told);
    vi.mocked(recordAnswer).mockRejectedValueOnce(new Error("taken"));

    await expect(resumeOf(partsOf(() => Promise.resolve({})) as never)(request)).rejects.toThrow(
      "taken",
    );

    expect(told).not.toHaveBeenCalled();
  });
});
