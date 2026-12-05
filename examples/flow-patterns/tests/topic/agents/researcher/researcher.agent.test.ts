import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { ResearcherAgent } from "../../../../src/topic/agents/researcher/researcher.agent.js";

describe("researcher-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent on its own — its prompt, tools and guardrails, no workflow, no model call
    const agent = await testAgent(ResearcherAgent);

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
