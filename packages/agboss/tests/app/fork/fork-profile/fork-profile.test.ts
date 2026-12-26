/** #1621 AC2: `overrides.profile` layers profile(s) over the instance for a single dry-run fork without changing the host app. */
import { describe, expect } from "vitest";
import { replyWith, testWith } from "../../../../src/testing/index.js";
import { execute } from "../../../helpers/flow.js";
import {
  ForkProfileApplication,
  ForkProfileStart,
  ProfileAgent,
} from "../fixtures/fork-profile/fork-profile.application.js";

const test = testWith(ForkProfileApplication);

describe("#1621 AC2: ForkOverrides.profile", () => {
  test("layers the named profile for this fork only and leaves the host application unchanged", async ({
    app,
    mockModel,
  }) => {
    const agent = mockModel(ProfileAgent).thenReturn(
      replyWith("base"),
      replyWith("strict"),
      replyWith("after"),
    );
    const source = await execute(app, ForkProfileStart, { text: "hi" });

    const forked = await app.fork({
      executionId: source.executionId,
      fromStep: "profile-agent",
      overrides: { profile: "strict" },
    });

    expect(forked.output).toEqual({ text: "strict" });
    const forkReq = agent.requests[1];
    expect(forkReq?.kind === "chat" && forkReq.system).toContain("Answer in one short sentence.");

    await execute(app, ForkProfileStart, { text: "hi again" });
    const afterReq = agent.requests[2];
    expect(afterReq?.kind === "chat" && afterReq.system).toContain("Answer politely.");
  });
});
