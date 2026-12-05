import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { SectionSplitterAgent } from "../../../../src/review/agents/section-splitter/section-splitter.agent.js";

describe("section-splitter-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent on its own — its prompt, tools and guardrails, no workflow, no model call
    const agent = await testAgent(SectionSplitterAgent);

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
