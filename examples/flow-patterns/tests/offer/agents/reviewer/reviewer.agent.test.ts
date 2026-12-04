import { testAgent } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { ReviewerAgent } from "../../../../src/offer/agents/reviewer/reviewer.agent.js";
import { OfferWorkflow } from "../../../../src/offer/workflows/offer/offer.workflow.js";

describe("reviewer-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent as its workflow configures it, on the application's defaults, as a workflow alone has none (its history input) — no model call
    const agent = await testAgent(ReviewerAgent, {
      workflow: OfferWorkflow,
      defaults: { models: { maxTokens: 8192 }, actions: { timeout: seconds(30) } },
    });

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
