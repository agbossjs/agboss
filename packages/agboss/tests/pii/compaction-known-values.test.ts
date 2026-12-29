/** The old turns of a thread hold a sensitive value of the execution: who compacts them reads it hidden, like every model. */
import { afterEach, describe, expect } from "vitest";
import { Application } from "../../src/application/application.js";
import type { Class } from "../../src/components/injection.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Agent,
  CompactionStrategy,
  inline,
  Memory,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type CompactionInput,
} from "../../src/index.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart } from "../helpers/flow.js";
import { CUSTOMER, DeskExecutionContext } from "./tool-answer-known-values.fixture.js";

@Memory({
  name: "model-memory",
  description: "One note of the thread, written by a model",
  ttl: Ttl.Forever,
  keptHistory: { maxTurns: 1000 },
  uncompactedTurns: 1,
  turnsBetweenCompactions: 1,
  compaction: {
    strategy: CompactionStrategy.SingleSummary,
    prompt: inline("Summarise the turns."),
    model: "test/compactor",
    summaryMaxTokens: 200,
  },
})
class ModelMemory {}

/** What `compact()` was given. */
const given: CompactionInput[] = [];

@Memory({
  name: "code-memory",
  description: "One note of the thread, written by code",
  ttl: Ttl.Forever,
  keptHistory: { maxTurns: 1000 },
  uncompactedTurns: 1,
  turnsBetweenCompactions: 1,
})
class CodeMemory {
  compact(input: CompactionInput): readonly string[] {
    given.push(input);
    return ["a note"];
  }
}

@Agent({
  name: "note-agent",
  description: "Answers",
  prompt: inline("Answer."),
  model: "test/note",
})
class NoteAgent {}

@WorkflowStart({
  name: "note-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
class NoteStart {}

@WorkflowFinish({
  name: "note-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
class NoteFinish {}

const deskOn = (memory: Class): Class => {
  @Workflow({
    name: "note-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(NoteStart).toAgent(NoteAgent).toFinish(NoteFinish)],
    defaults: { models: { maxTokens: 1000 } },
    memory,
  })
  class NoteWorkflow {}

  @Application({
    name: "note-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [NoteWorkflow],
    executionContext: DeskExecutionContext,
    budgets: TEST_BUDGETS,
  })
  class NoteApplication {}
  return NoteApplication;
};

/** Three turns of the customer's thread: the first is compacted before the third. */
const threeTurns = async (app: Parameters<typeof execute>[0]): Promise<void> => {
  const execution = { userId: CUSTOMER };
  const first = await execute(app, NoteStart, { text: `I am ${CUSTOMER}` }, { execution });
  for (const text of ["and then?", "and now?"])
    await execute(app, NoteStart, { text }, { execution, threadId: first.threadId });
};

afterEach(() => {
  given.length = 0;
});

describe("a compaction of turns that hold a sensitive value of the execution", () => {
  testWith(deskOn(ModelMemory))("its model never reads the value", async ({ app, mockModel }) => {
    mockModel(NoteAgent).thenReturnAlways(replyWith("ok"));
    const compactor = mockModel(ModelMemory).thenReturnAlways(replyWith("a note"));

    await threeTurns(app);

    const read = JSON.stringify(compactor.requests);
    expect(read).toContain("I am <user-id>");
    expect(read).not.toContain(CUSTOMER);
  });

  testWith(deskOn(CodeMemory))(
    "its compact() never reads the value",
    async ({ app, mockModel }) => {
      mockModel(NoteAgent).thenReturnAlways(replyWith("ok"));

      await threeTurns(app);

      const read = JSON.stringify(given);
      expect(read).toContain("I am <user-id>");
      expect(read).not.toContain(CUSTOMER);
    },
  );
});
