import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { VendorRankerAgent } from "../../../../src/vendor/agents/vendor-ranker/vendor-ranker.agent.js";

describe("vendor-ranker-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent on its own — its prompt, tools and guardrails, no workflow, no model call
    const agent = await testAgent(VendorRankerAgent);

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
