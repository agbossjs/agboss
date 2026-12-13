/**
 * #1525 — a declared `loopPolicy` in the resume contract an application's build carries: the resolved
 * policy on the agent's node, so a later build that adds or tightens it is `[resume.tightened-limit]`;
 * an agent that declares none carries no policy at all.
 */
import { describe, expect, it } from "vitest";
import { describeApplicationData } from "../../src/describe/index.js";
import { resumeSnapshotOf } from "../../src/resume/resume-contracts.js";
import { SpinApplication } from "../graph/agent-loop/fixtures/loop-policy.fixture.js";

/** The resume snapshot of the build, made inside each test: a mutant of the contract is live by then. */
async function snapshotOf() {
  const data = await describeApplicationData(SpinApplication);
  return resumeSnapshotOf(data.application.name, data.workflows);
}

describe("#1525: the loop policy in the resume contract", () => {
  it("is on the node of an agent that declares one, resolved", async () => {
    const snapshot = await snapshotOf();
    expect(
      snapshot.workflows["lenient-workflow"]?.nodes["lenient-agent"]?.agent?.loopPolicy,
    ).toEqual({
      identicalCalls: { remindAt: 2, failAt: 3 },
      consecutiveErrors: { remindAt: 3, failAt: 4 },
      windowSize: 20,
      ignoreTools: ["search-tool"],
    });
  });

  it("is absent from the node of an agent that declares none", async () => {
    const snapshot = await snapshotOf();
    expect(snapshot.workflows["plain-workflow"]?.nodes["plain-agent"]?.agent).not.toHaveProperty(
      "loopPolicy",
    );
  });
});
