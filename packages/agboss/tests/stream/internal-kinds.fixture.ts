/**
 * Two internal model kinds on a chat model, for the canary (#1004): an output guardrail and a
 * quorum arbiter. The guarded agent answers in text (its own call is heard); the quorum's agents
 * answer through an answer tool (they stream no text), so a canary in the stream is the arbiter's.
 */
import {
  Agent,
  Arbiter,
  OutputGuardrail,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
  type Tracked,
  Action,
  inline,
  Ttl,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart, toAgent } from "../helpers/flow.js";
import { MODEL_PROVIDERS } from "../judges/fixtures/judged.workflow.js";
import { LocalModelProvider } from "../models/providers.fixture.js";
import { seconds, days } from "../../src/units/index.js";

@OutputGuardrail({
  name: "chat-guardrail",
  description: "Blocks an answer on a chat model",
  prompt: inline("Is the answer forbidden?"),
  model: "local/llama",
  threshold: 0.8,
  refusal: "Refused.",
})
export class ChatGuardrail {}

@Agent({
  name: "guarded-text-agent",
  prompt: inline("Write."),
  description: "Writes",
  model: "local/llama",
  guardrails: [ChatGuardrail],
})
export class GuardedTextAgent {}

@WorkflowStart({
  name: "guarded-text-workflow-start",
  description: "A task",
  input: WorkflowStartTextDto,
})
export class GuardedTextStart {}

@WorkflowFinish({
  name: "guarded-text-workflow-finish",
  description: "Reply",
  output: WorkflowFinishTextDto,
})
class GuardedTextFinish {}

@Workflow({
  name: "guarded-text-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(GuardedTextStart).toAgent(GuardedTextAgent).toFinish(GuardedTextFinish)],
  defaults: { actions: { timeout: seconds(30) }, models: { temperature: 0, maxTokens: 1000 } },
})
class GuardedTextWorkflow {}

export class OwnerDto {
  @Text({ prompt: "who owns the rota" })
  owner!: string;
}

export class OwnersDto {
  @Text({ prompt: "the owners named" })
  owners!: string;
}

@Agent({
  name: "owner-answer-agent",
  description: "Names the rota's owner",
  prompt: inline("Name the owner."),
  model: "local/llama",
  output: OwnerDto,
})
export class OwnerAgent {}

@Arbiter({
  name: "chat-arbiter",
  model: "local/llama",
  prompt: inline("Count an answer that names an owner."),
  criteria: [{ target: OwnerAgent, prompt: "Names the owner" }],
})
export class ChatArbiter {}

@WorkflowStart({
  name: "owners-workflow-start",
  description: "A question",
  input: WorkflowStartTextDto,
})
export class OwnersStart {}

@Action({
  timeout: seconds(30),
  name: "owners-action",
  description: "The owners",
  effect: "read-only",
  input: { answers: listOf(OwnerDto) },
  output: OwnersDto,
})
class OwnersAction {
  async execute(input: { readonly answers: readonly Tracked<OwnerDto>[] }): Promise<OwnersDto> {
    return { owners: input.answers.map((answer) => answer.owner).join("; ") };
  }
}

@WorkflowFinish({
  name: "owners-workflow-finish",
  description: "The owners",
  output: OwnersDto,
})
class OwnersFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "owners-quorum-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(OwnersStart)
      .inParallel([toAgent(OwnerAgent), toAgent(OwnerAgent)])
      .arbitratedBy(ChatArbiter)
      .joinQuorum({ min: 2 })
      .toAction(OwnersAction)
      .toFinish(OwnersFinish),
  ],
})
class OwnersWorkflow {}

@Application({
  name: "internal-kinds-application",
  modelProvider: LocalModelProvider,
  version: "1.0.0",
  workflows: [GuardedTextWorkflow, OwnersWorkflow],
  providers: MODEL_PROVIDERS,
  budgets: TEST_BUDGETS,
})
export class InternalKindsApplication {}
