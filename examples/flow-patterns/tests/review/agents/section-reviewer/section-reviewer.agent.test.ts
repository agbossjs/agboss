import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { SectionReviewerAgent } from "../../../../src/review/agents/section-reviewer/section-reviewer.agent.js";

describe("section-reviewer-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent on its own — its prompt, tools and guardrails, no workflow, no model call
    const agent = await testAgent(SectionReviewerAgent);

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
