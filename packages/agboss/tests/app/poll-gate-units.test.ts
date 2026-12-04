/**
 * #1492 with ADR-0043: the guard of a poll over the tree's resting run — a tree that does not rest yet is polled (nothing to
 * compare), a tree resting under versions this build cannot continue is not, and the question asked is the resume gate's.
 */
import { describe, expect, it, vi } from "vitest";
import { pollGateOf } from "../../src/app/poll-gate.js";
import { ResumeDecision } from "../../src/run/resume-guard.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { asFixture } from "../helpers/as-fixture.js";

const VERSIONS = { workflowVersion: "1.0.0", configHash: "hash-a" };

type Parts = Parameters<typeof pollGateOf>[0];

function gate(
  stored: { runId: string; workflowVersion: string; configHash: string } | undefined,
  current = VERSIONS,
  policy?: Parts["policy"],
) {
  const find = vi.fn(() =>
    Promise.resolve(
      stored === undefined
        ? undefined
        : {
            run: { runId: stored.runId },
            workflowVersion: stored.workflowVersion,
            configHash: stored.configHash,
          },
    ),
  );
  const parts = asFixture<Parts>({
    paused: { find },
    ownBuild: undefined,
    current,
    policy,
    rootWorkflow: "order-workflow",
  });
  return { check: pollGateOf(parts), find };
}

describe("#1492 pollGateOf", () => {
  it("asks for the thread's resting run of the pause's tenant", async () => {
    const { check, find } = gate(undefined);

    await check(pauseOf("p1"));

    expect(find).toHaveBeenCalledWith({ tenantId: "default", threadId: "thread-1" });
  });

  it("a tree that does not rest yet (no run, or another run's) is polled", async () => {
    expect(await gate(undefined).check(pauseOf("p1"))).toBe(true);
    expect(
      await gate({ runId: "another-run", workflowVersion: "9", configHash: "x" }).check(
        pauseOf("p1"),
      ),
    ).toBe(true);
  });

  it("a tree resting under the same versions is polled; under another config hash it is not, unless the project's policy says resume", async () => {
    const rested = { runId: "run-1", ...VERSIONS };
    const other = { ...VERSIONS, configHash: "hash-b" };

    expect(await gate(rested).check(pauseOf("p1"))).toBe(true);
    expect(await gate(rested, other).check(pauseOf("p1"))).toBe(false);
    expect(await gate(rested, other, () => ResumeDecision.Resume).check(pauseOf("p1"))).toBe(true);
    expect(await gate(rested, other, () => ResumeDecision.Reject).check(pauseOf("p1"))).toBe(false);
  });
});
