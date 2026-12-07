import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { ApprovalAgent } from "../../../../src/credit/agents/approval/approval.agent.js";

describe("approval-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent on its own — its prompt, tools and guardrails, no workflow, no model call
    const agent = await testAgent(ApprovalAgent);

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
