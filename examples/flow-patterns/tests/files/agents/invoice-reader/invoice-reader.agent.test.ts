import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { InvoiceReaderAgent } from "../../../../src/files/agents/invoice-reader/invoice-reader.agent.js";
import { InvoiceWorkflow } from "../../../../src/files/workflows/invoice/invoice.workflow.js";

describe("invoice-reader-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent as its workflow configures it (its file policy, its history input), on the test runner's bounds — no model call
    const agent = await testAgent(InvoiceReaderAgent, {
      workflow: InvoiceWorkflow,
    });

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
