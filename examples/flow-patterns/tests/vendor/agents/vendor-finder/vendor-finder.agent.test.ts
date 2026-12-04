import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { VendorFinderAgent } from "../../../../src/vendor/agents/vendor-finder/vendor-finder.agent.js";

describe("vendor-finder-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent on its own — its prompt, tools and guardrails, no workflow, no model call
    const agent = await testAgent(VendorFinderAgent);

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
