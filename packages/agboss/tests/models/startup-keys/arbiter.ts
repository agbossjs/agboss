import {
  Agent,
  Arbiter,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
  type Class,
  type Tracked,
  Action,
  inline,
  Ttl,
} from "../../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import { onStart, toAgent } from "../../helpers/flow.js";
import { LocalModelProvider } from "../providers.fixture.js";
import { seconds, days } from "../../../src/units/index.js";

export class AnswerDto {
  @Text({ prompt: "an answer" })
  answer!: string;
}

/** Two copies of a local agent, accepted by a model arbiter on `model`. */
export function arbiterWorkflow(model: string, modelProvider: Class): Class {
  @Agent({
    name: "ans-agent",
    description: "A",
    prompt: inline("A."),
    model: "local/llama",
    modelProvider: LocalModelProvider,
    output: AnswerDto,
  })
  class AnsAgent {}
  @Arbiter({
    name: "ans-arbiter",
    model,
    modelProvider,
    prompt: inline("Count it."),
    criteria: [{ target: AnsAgent, prompt: "ok" }],
  })
  class AnsArbiter {}
  @WorkflowStart({
    name: "ans-start-workflow-start",
    description: "q",
    input: WorkflowStartTextDto,
  })
  class AnsStart {}
  @Action({
    timeout: seconds(30),
    name: "ans-finish-action",
    description: "f",
    effect: "read-only",
    input: { answers: listOf(AnswerDto) },
    output: WorkflowFinishTextDto,
  })
  class AnsAction {
    async execute(i: {
      readonly answers: readonly Tracked<AnswerDto>[];
    }): Promise<WorkflowFinishTextDto> {
      return { text: String(i.answers.length) };
    }
  }

  @WorkflowFinish({
    name: "ans-finish-workflow-finish",
    description: "f",
    output: WorkflowFinishTextDto,
  })
  class AnsFinish {}
  @Workflow({
    defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
    name: "ans-workflow",
    modelProvider: LocalModelProvider,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      onStart(AnsStart)
        .inParallel([toAgent(AnsAgent), toAgent(AnsAgent)])
        .arbitratedBy(AnsArbiter)
        .joinQuorum({ min: 2 })
        .toAction(AnsAction)
        .toFinish(AnsFinish),
    ],
  })
  class AnsWorkflow {}
  return AnsWorkflow;
}
