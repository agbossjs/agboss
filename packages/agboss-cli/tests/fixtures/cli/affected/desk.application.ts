// `agboss eval run --affected` / `eval plan` fixture (#863): a project that imports the framework by its
// package name, so the CLI's analyzer reads the sources of its components and digests them (the framework's
// own fixtures import its sources by path, which the analyzer does not take for the framework).
import {
  Agent,
  Application,
  ComponentKind,
  inline,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  days,
} from "@agboss/core";
import { fromSource } from "@agboss/core/internal";
import { Text, WorkflowFinishTextDto } from "@agboss/core/dto";
import {
  ModelCost,
  ModelProvider,
  ModelProviderMessageRole,
  type ModelProviderHandler,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "@agboss/core/models";
import { seconds, usd } from "@agboss/core/units";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";

export class AskDto {
  @Text({ prompt: "the question" })
  text!: string;
}

export class OrderLookupDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}

export class OrderStatusDto {
  @Text()
  status!: string;
}

@Tool({
  name: "lookup-tool",
  description: "An order's status",
  effect: "read-only",
  input: OrderLookupDto,
  output: OrderStatusDto,
})
export class LookupTool {
  execute({ orderId }: OrderLookupDto): Promise<OrderStatusDto> {
    return Promise.resolve({ status: `order ${orderId} shipped` });
  }
}

@ModelProvider({
  name: "scripted-model-provider",
  description: "Answers by the request: a lookup, then the tool's result",
  timeout: seconds(5),
  maxStreamDuration: seconds(30),
  cost: ModelCost.fromPrices({ "cli/desk": { inputPerMillion: usd(1), outputPerMillion: usd(1) } }),
})
export class ScriptedModelProvider implements ModelProviderHandler {
  complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    const result = request.messages.find(
      (message) => message.role === ModelProviderMessageRole.Tool,
    );
    const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
    if (result === undefined)
      return Promise.resolve({
        text: "",
        toolCalls: [{ id: "call-1", name: "lookup-tool", arguments: { orderId: "7" } }],
        usage,
      });
    return Promise.resolve({ text: `It says: ${result.text}`, usage });
  }
}

@Agent({
  name: "lookup-agent",
  description: "Looks orders up",
  prompt: inline("Look the order up."),
  model: "cli/desk",
  input: { message: AskDto },
  tools: [LookupTool],
})
export class LookupAgent {}

@WorkflowStart({ name: "ask-workflow-start", description: "A question", input: AskDto })
export class AskWorkflowStart {}

@WorkflowFinish({
  name: "answer-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class AnswerWorkflowFinish {}

@Workflow({
  name: "lookup-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    fromSource({ kind: ComponentKind.WorkflowStart, node: AskWorkflowStart })
      .toAgent(LookupAgent)
      .toFinish(AnswerWorkflowFinish),
  ],
})
export class LookupWorkflow {}

@Application({
  name: "affected-application",
  modelProvider: ScriptedModelProvider,
  version: "1.0.0",
  workflows: [LookupWorkflow],
  budgets: TEST_BUDGETS,
  defaults: { models: { maxTokens: 4096 } },
  providers: [ScriptedModelProvider],
})
export class AffectedApplication {}
