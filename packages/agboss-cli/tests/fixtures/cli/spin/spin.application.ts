// `agboss eval run` fixture of a tool spin (#1525): an agent with no loopPolicy whose transport model looks
// order 7 up three times with the same arguments before it answers — no network, no key — and the suite
// next to it (eval-suites/), whose case expects order 8 and so fails with the spin in its trace.
import { Agent, Application, inline, Ttl, Workflow } from "../../../../../agboss/src/index.js";
import {
  ModelCost,
  ModelProvider,
  ModelProviderMessageRole,
  type ModelProviderHandler,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "../../../../../agboss/src/models/index.js";
import { minutes, seconds, usd } from "../../../../../agboss/src/units/index.js";
import {
  AnswerWorkflowFinish,
  AskDto,
  AskWorkflowStart,
  LookupTool,
} from "../../../../../agboss/tests/flow/fixtures/evals.fixture.js";
import { onStart } from "../../../../../agboss/tests/flow/fixtures/paths.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";
import { days } from "@agboss/core/units";

/** How many times the model looks the same order up before it answers. */
const LOOKUPS = 3;

/** Looks order 7 up `LOOKUPS` times, one call per move, then answers with what the tool said last. */
@ModelProvider({
  name: "spinning-model-provider",
  description: "Repeats one lookup before it answers",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({ "cli/spin": { inputPerMillion: usd(1), outputPerMillion: usd(1) } }),
})
export class SpinningModelProvider implements ModelProviderHandler {
  complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    const results = request.messages.filter(
      (message) => message.role === ModelProviderMessageRole.Tool,
    );
    const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
    if (results.length < LOOKUPS)
      return Promise.resolve({
        text: "",
        toolCalls: [
          {
            id: `call-${String(results.length + 1)}`,
            name: "lookup-tool",
            arguments: { orderId: "7" },
          },
        ],
        usage,
      });
    return Promise.resolve({ text: `It says: ${results.at(-1)?.text ?? ""}`, usage });
  }
}

@Agent({
  name: "spin-agent",
  description: "Looks orders up, again and again",
  prompt: inline("Look the order up."),
  model: "cli/spin",
  input: { message: AskDto },
  tools: [LookupTool],
})
export class SpinAgent {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "spin-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(AskWorkflowStart).toAgent(SpinAgent).toFinish(AnswerWorkflowFinish)],
})
export class SpinWorkflow {}

@Application({
  name: "spin-application",
  modelProvider: SpinningModelProvider,
  version: "1.0.0",
  workflows: [SpinWorkflow],
  budgets: TEST_BUDGETS,
  providers: [SpinningModelProvider],
})
export class SpinApplication {}
