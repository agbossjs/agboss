import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Agent,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days } from "../../../src/units/index.js";

/**
 * #646 — the documented pattern: two executions started and the clock advanced at once. Each one's
 * agent waits on the clock (`waitFor(seconds(5))`) in its model call, holding one of the instance's
 * two step slots, so readiness is `Degraded` once both have reached that wait.
 */

export class ChunkDraftDto {
  @Text({ prompt: "what the chunk says" })
  summary!: string;
}

@Agent({
  name: "chunk-worker-agent",
  description: "Summarises a chunk",
  prompt: inline("Summarise the chunk."),
  model: "test/chunk-worker",
  input: { task: WorkflowStartTextDto },
  output: ChunkDraftDto,
})
export class ChunkWorkerAgent {}

@WorkflowStart({
  name: "chunk-workflow-start",
  description: "A chunk",
  input: WorkflowStartTextDto,
})
export class ChunkWorkflowStart {}

@WorkflowFinish({
  name: "chunk-workflow-finish",
  description: "Its summary",
  output: ChunkDraftDto,
})
export class ChunkWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "chunk-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(ChunkWorkflowStart)
    .toAgent(ChunkWorkerAgent)
    .toFinish(ChunkWorkflowFinish)],
})
export class ChunkWorkflow {}

@Application({
  name: "busy-slots-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [ChunkWorkflow],
  budgets: TEST_BUDGETS,
  executionLimits: { maxConcurrentSteps: 2 },
})
export class BusySlotsApplication {}
