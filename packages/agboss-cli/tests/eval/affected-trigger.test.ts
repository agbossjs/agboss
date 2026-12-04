/** #863: the trigger `--affected` decides by fails closed — a protected-branch run can never be talked out of running a suite. */
import { JudgeGateTrigger } from "@agboss/core/internal";
import { describe, expect, it } from "vitest";
import { affectedTriggerOf } from "../../src/eval/judge-gate-trust.js";
import { isAffectedIgnoredBy } from "../../src/eval/affected.js";

const PR = JudgeGateTrigger.PullRequest;

describe("affectedTriggerOf", () => {
  it.each([
    [{ CI: "true", GITHUB_EVENT_NAME: "push" }],
    [{ CI: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF_PROTECTED: "true" }],
    [{ GITHUB_EVENT_NAME: "pull_request", GITHUB_REF_PROTECTED: "true" }],
    [{ CI: "true", GITHUB_EVENT_NAME: "merge_group" }],
    [{ CI: "true", GITHUB_EVENT_NAME: "workflow_dispatch" }],
    [{ BUILDKITE: "true" }],
    [{ CI: "1" }],
  ])("%j is a whole run", (env) => {
    expect(isAffectedIgnoredBy(affectedTriggerOf(env, PR))).toBe(true);
  });

  it("only a GitHub pull request, or a person's own run, may select", () => {
    expect(affectedTriggerOf({ CI: "true", GITHUB_EVENT_NAME: "pull_request" }, PR)).toBe(PR);
    expect(affectedTriggerOf({}, JudgeGateTrigger.Local)).toBe(JudgeGateTrigger.Local);
  });

  it("keeps a schedule and a release as they are, and a false flag is not a protected ref", () => {
    expect(affectedTriggerOf({ CI: "true" }, JudgeGateTrigger.Schedule)).toBe(
      JudgeGateTrigger.Schedule,
    );
    expect(
      affectedTriggerOf(
        { CI: "true", GITHUB_EVENT_NAME: "pull_request", GITHUB_REF_PROTECTED: "false" },
        PR,
      ),
    ).toBe(PR);
  });
});
