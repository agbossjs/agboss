import { testAgent } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { AudioNoteAgent } from "../../../../src/files/agents/audio-note/audio-note.agent.js";
import { AudioNoteWorkflow } from "../../../../src/files/workflows/audio-note/audio-note.workflow.js";

describe("audio-note-agent", () => {
  it("reads the prompt it declares, with the message in it", async () => {
    // the agent as its workflow configures it (its file policy, its history input), on the test runner's bounds — no model call
    const agent = await testAgent(AudioNoteAgent, {
      workflow: AudioNoteWorkflow,
    });

    const { instructions, message } = await agent.renderPrompt("Hello");

    expect(instructions).not.toBe("");
    expect(message).toContain("Hello");
    await agent.close();
  });
});
