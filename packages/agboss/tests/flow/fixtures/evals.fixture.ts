// `agboss eval run` / `agboss check` fixture (#396 PR 2): a desk whose one agent looks an order up
// through a transport model provider that answers by the request — no network, no key — and two
// eval suites next to it (eval-suites/), one of them broken for `agboss check`.
import {
  Agent,
  Application,
  DecidedBy,
  Judge,
  JudgeVerdict,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  toolCallsOf,
  ToolCallStatus,
  type JudgeHandler,
  type JudgeInput,
  inline,
  Ttl,
} from "../../../src/index.js";
import { Text, WorkflowFinishTextDto } from "../../../src/dto/index.js";
import {
  ModelCost,
  ModelProvider,
  ModelProviderMessageRole,
  RetryPolicy,
  type ModelProviderHandler,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "../../../src/models/index.js";
import { minutes, seconds, usd, days } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "./budgets.js";
import { onStart } from "./paths.js";
import { CircuitBreakerPolicy } from "../../../src/models/circuit-breaker-policy.js";

/** A question to the desk (its own DTO: the fixture's module exports every class it uses). */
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

/** Looks the order up first, then answers with what the tool said. */
@ModelProvider({
  name: "scripted-model-provider",
  description: "Answers by the request: a lookup, then the tool's result",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({ "cli/desk": { inputPerMillion: usd(1), outputPerMillion: usd(1) } }),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 5,
    failureWindow: minutes(1),
    openDuration: seconds(30),
  }),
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

@WorkflowStart({
  name: "ask-workflow-start",
  description: "A question",
  input: AskDto,
})
export class AskWorkflowStart {}

@WorkflowFinish({
  name: "answer-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class AnswerWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "lookup-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(AskWorkflowStart)
    .toAgent(LookupAgent)
    .toFinish(AnswerWorkflowFinish)],
})
export class LookupWorkflow {}

/** A code judge: one lookup, and the answer says what it found. */
@Judge({
  name: "quotes-lookup-judge",
  description: "The answer quotes the lookup",
  output: WorkflowFinishTextDto,
})
export class QuotesLookupJudge implements JudgeHandler<WorkflowFinishTextDto> {
  judge({ output, toolCalls }: JudgeInput<WorkflowFinishTextDto>): Promise<JudgeVerdict> {
    const [lookup] = toolCallsOf(LookupTool, toolCalls);
    const status = lookup?.status === ToolCallStatus.Succeeded ? lookup.output.status : "";
    return Promise.resolve(
      status !== "" && output.text.includes(status)
        ? JudgeVerdict.passed()
        : JudgeVerdict.failed("the answer does not quote the lookup"),
    );
  }
}

@Application({
  name: "evals-application",
  modelProvider: ScriptedModelProvider,
  version: "1.0.0",
  workflows: [LookupWorkflow],
  budgets: TEST_BUDGETS,
  providers: [ScriptedModelProvider],
})
export class EvalsApplication {}
