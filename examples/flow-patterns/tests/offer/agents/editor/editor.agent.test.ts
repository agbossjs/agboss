import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { EditorAgent } from "../../../../src/offer/agents/editor/editor.agent.js";

describe("editor-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent on its own — its prompt, tools and guardrails, no workflow, no model call
    const agent = await testAgent(EditorAgent);

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
