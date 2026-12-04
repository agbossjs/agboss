import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { LegalCheckAgent } from "../../../../src/intake/agents/legal-check/legal-check.agent.js";

describe("legal-check-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent on its own — its prompt, tools and guardrails, no workflow, no model call
    const agent = await testAgent(LegalCheckAgent);

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
