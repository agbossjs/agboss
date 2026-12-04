import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { FastScreenAgent } from "../../../../src/intake/agents/fast-screen/fast-screen.agent.js";

describe("fast-screen-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent on its own — its prompt, tools and guardrails, no workflow, no model call
    const agent = await testAgent(FastScreenAgent);

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
