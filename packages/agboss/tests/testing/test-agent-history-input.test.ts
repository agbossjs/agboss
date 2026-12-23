/**
 * #995: `testAgent(Agent)` runs an agent whose input is a `historyOf(...)` with no workflow, and
 * `testAgent(Agent, { workflow })` needs no application `defaults` of its own.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  Agent,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  historyOf,
  inline,
  onStart,
} from "../../src/index.js";
import { Text } from "../../src/dto/index.js";
import { Ttl, days } from "../../src/units/index.js";
import { testAgent, type AgentRunner } from "../../src/testing/index.js";

class DraftDto {
  @Text({ prompt: "the draft" })
  body!: string;
}

class VerdictDto {
  @Text()
  verdict!: string;
}

@Agent({
  name: "history-reader-agent",
  description: "Reads a draft with its earlier version",
  prompt: inline("Review the draft."),
  model: "test/model",
  input: { draft: historyOf(DraftDto, { maxPrevious: 1 }) },
  output: VerdictDto,
})
class HistoryReaderAgent {}

@WorkflowStart({ name: "history-start-workflow-start", description: "The draft", input: DraftDto })
class HistoryStart {}

@WorkflowFinish({
  name: "history-finish-workflow-finish",
  description: "The verdict",
  output: VerdictDto,
})
class HistoryFinish {}

@Workflow({
  name: "history-workflow",
  version: "0.0.0",
  runTtl: days(7),
  historyTtl: Ttl.None,
  // the builder's types follow a project's generated tables; this graph stands alone
  flow: [
    onStart(HistoryStart as never)
      .toAgent(HistoryReaderAgent as never)
      .toFinish(HistoryFinish as never),
  ],
})
class HistoryWorkflow {}

let runner: AgentRunner | undefined;
afterEach(async () => {
  await runner?.close();
  runner = undefined;
});

describe("#995: history inputs and defaults", () => {
  it("an agent whose input is a historyOf runs with no workflow", async () => {
    runner = await testAgent(HistoryReaderAgent);
    const { message } = await runner.renderPrompt("hello");
    expect(message).toContain("hello");
  });

  it("a workflow without defaults of its own assembles on the test runner's bounds", async () => {
    runner = await testAgent(HistoryReaderAgent, { workflow: HistoryWorkflow });
    const { message } = await runner.renderPrompt("hello");
    expect(message).toContain("hello");
  });
});
