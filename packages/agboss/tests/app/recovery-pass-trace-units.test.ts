/**
 * #1611 (recovery shard): the pass a recovery starts says why it took the lease (the link of a lost
 * pass), and a resume it makes of an answered pause counts the pause's wait on the application's business
 * time.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recoveryPassOf } from "../../src/app/recovery-pass.js";
import { NotPausedError } from "../../src/run/resume-agent.js";
import type { InterruptedRun } from "../../src/run/continue-agent.js";
import type { Clock } from "../../src/infrastructure/clock.js";
import { VirtualClock } from "../../src/testing/clock.js";

const mocks = vi.hoisted(() => ({
  treeResumeNow: vi.fn(),
  untakenOf: vi.fn(),
  continueAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));

vi.mock("../../src/app/tree-resume.js", () => ({
  treeResumeNow: mocks.treeResumeNow,
  untakenOf: mocks.untakenOf,
  callWithLostPasses: (_parts: unknown, _state: unknown, call: unknown) => Promise.resolve(call),
}));
vi.mock("../../src/run/continue-agent.js", async (actual) => ({
  ...(await actual<typeof import("../../src/run/continue-agent.js")>()),
  continueAgent: mocks.continueAgent,
}));
vi.mock("../../src/run/resume-agent.js", async (actual) => ({
  ...(await actual<typeof import("../../src/run/resume-agent.js")>()),
  resumeAgent: mocks.resumeAgent,
}));

const PAUSING = `00-${"1".repeat(32)}-${"2".repeat(16)}-01`;
const ASKED = new Date("2026-12-01T10:00:00.000Z");
const interrupted = {
  runId: "root-1",
  threadId: "thread-1",
  tenantId: "acme",
  turnId: "tern-1",
} as InterruptedRun;
const signal = new AbortController().signal;
const call = { signal } as never;
const clockAt = (iso: string): Clock => new VirtualClock(new Date(iso));

function partsOf(deps: object, stored: unknown) {
  return {
    deps: {
      turns: { byIds: () => Promise.resolve([{ status: "running" }]) },
      ...deps,
    },
    paused: { find: () => Promise.resolve(stored) },
  } as never;
}

beforeEach(() => {
  mocks.treeResumeNow.mockReset();
  mocks.continueAgent.mockReset();
  mocks.resumeAgent.mockReset();
  mocks.untakenOf.mockReset();
});

describe("#1611: the pass of a recovery", () => {
  it("carries the facts of the take to the pass that continues the last checkpoint", async () => {
    mocks.treeResumeNow.mockResolvedValue(undefined);
    const takeover = { reason: "recovered", token: 3, previousToken: 2 };

    const recovery = await recoveryPassOf(partsOf({}, undefined), interrupted, call, takeover);
    await recovery?.pass({} as never, signal);

    expect(mocks.continueAgent).toHaveBeenCalledWith(
      interrupted,
      {},
      expect.objectContaining({ signal, takeover }),
    );
  });

  describe("an answered pause it resumes: the wait is counted on the business time", () => {
    const resume = {
      values: {},
      pauseIds: ["pause-1"],
      decisions: [],
      answerers: [],
      taken: [{ pauseId: "pause-1", tenantId: "acme", askedAt: ASKED, traceparent: PAUSING }],
    };
    const stored = { run: { runId: "root-1" } };

    async function waitOf(deps: object): Promise<unknown> {
      mocks.treeResumeNow.mockResolvedValue(resume);
      const recovery = await recoveryPassOf(partsOf(deps, stored), interrupted, call);
      await recovery?.pass({} as never, signal);
      const options = mocks.resumeAgent.mock.calls[0]?.[3] as {
        traceOrigin: { links: { attributes: Record<string, unknown> }[] };
      };
      return options.traceOrigin.links[0]?.attributes["agboss.pause.wait_ms"];
    }

    it("the business clock when the application has one, whatever the clock says", async () => {
      expect(
        await waitOf({
          businessClock: clockAt("2026-12-01T10:00:10.000Z"),
          clock: clockAt("2026-12-01T10:00:50.000Z"),
        }),
      ).toBe(10_000);
    });

    it("the clock when there is no business clock", async () => {
      expect(await waitOf({ clock: clockAt("2026-12-01T10:00:20.000Z") })).toBe(20_000);
    });

    it("the system clock when there is neither", async () => {
      const wait = await waitOf({});
      expect(wait).toBeGreaterThan(Date.now() - ASKED.getTime() - 60_000);
      expect(wait).toBeLessThanOrEqual(Date.now() - ASKED.getTime());
    });
  });
});

describe("#1614: a child took its answer and ended between the plan of the pass and the pass", () => {
  const resume = { values: {}, pauseIds: ["pause-1"], decisions: [], taken: [] };
  const run = { runId: "root-1", turnId: "tern-1" };
  const NOTHING_WAITS = new NotPausedError({ message: "nothing waits" });

  /** The pass of a tree with that answer, whose `resumeAgent` fails with `error`. */
  async function passFailing(error: Error): Promise<unknown> {
    mocks.treeResumeNow.mockResolvedValue(resume);
    mocks.resumeAgent.mockRejectedValue(error);
    mocks.continueAgent.mockResolvedValue("continued");
    const versioned = { ...interrupted, startedVersion: "1.0.0" };
    const recovery = await recoveryPassOf(partsOf({}, { run }), versioned, call);
    return recovery?.pass({} as never, signal);
  }

  it("the tree goes on from its checkpoint", async () => {
    mocks.untakenOf.mockResolvedValue([]);

    expect(await passFailing(NOTHING_WAITS)).toBe("continued");
    expect(mocks.continueAgent).toHaveBeenCalledExactlyOnceWith(
      { ...run, startedVersion: "1.0.0" },
      {},
      expect.objectContaining({ signal }),
    );
  });

  it("an answer still untaken is no such end: the failure stays", async () => {
    mocks.untakenOf.mockResolvedValue([{ pauseId: "pause-1" }]);

    await expect(passFailing(NOTHING_WAITS)).rejects.toBe(NOTHING_WAITS);
    expect(mocks.continueAgent).not.toHaveBeenCalled();
  });

  it("any other failure of the pass stays", async () => {
    const broken = new Error("the store is away");
    mocks.untakenOf.mockResolvedValue([]);

    await expect(passFailing(broken)).rejects.toBe(broken);
    expect(mocks.continueAgent).not.toHaveBeenCalled();
  });
});
