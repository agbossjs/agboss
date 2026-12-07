import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { KycAgent } from "../../../../src/files/agents/kyc/kyc.agent.js";
import { KycWorkflow } from "../../../../src/files/workflows/kyc/kyc.workflow.js";

describe("kyc-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent as its workflow configures it (its file policy, its history input), on the test runner's bounds — no model call
    const agent = await testAgent(KycAgent, {
      workflow: KycWorkflow,
    });

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
