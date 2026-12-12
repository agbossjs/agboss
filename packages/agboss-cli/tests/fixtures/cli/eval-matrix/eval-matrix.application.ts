// `agboss eval matrix` fixture (#1476): the framework's evals desk under a model provider that answers by the model it is
// asked for — `cli/desk` looks the order up, `cli/cheap` does too at a tenth of the price, `cli/weak` never uses the tool —
// and three profiles (config/): the application as written is the base, `cheap` and `weak` change the agent's model.
import { Application } from "../../../../../agboss/src/index.js";
import {
  ModelCost,
  ModelProvider,
  ModelProviderMessageRole,
  type ModelProviderHandler,
  type ModelProviderRequest,
  type ModelProviderResponse,
} from "../../../../../agboss/src/models/index.js";
import { minutes, seconds, usd } from "../../../../../agboss/src/units/index.js";
import { LookupWorkflow } from "../../../../../agboss/tests/flow/fixtures/evals.fixture.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";

/** The same lookup under three models: what each costs per million tokens, and what each does. */
@ModelProvider({
  name: "matrix-model-provider",
  description:
    "desk looks the order up, cheap too at a tenth of the price, weak never uses the tool",
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromPrices({
    "cli/desk": { inputPerMillion: usd(1), outputPerMillion: usd(1) },
    "cli/cheap": { inputPerMillion: usd(0.1), outputPerMillion: usd(0.1) },
    "cli/weak": { inputPerMillion: usd(0.5), outputPerMillion: usd(0.5) },
  }),
})
export class MatrixModelProvider implements ModelProviderHandler {
  complete(request: ModelProviderRequest): Promise<ModelProviderResponse> {
    const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
    if (request.model === "cli/weak") return Promise.resolve({ text: "I do not know.", usage });
    const result = request.messages.find(
      (message) => message.role === ModelProviderMessageRole.Tool,
    );
    if (result === undefined)
      return Promise.resolve({
        text: "",
        toolCalls: [{ id: "call-1", name: "lookup-tool", arguments: { orderId: "7" } }],
        usage,
      });
    return Promise.resolve({ text: `It says: ${result.text}`, usage });
  }
}

@Application({
  name: "eval-matrix-application",
  modelProvider: MatrixModelProvider,
  version: "1.0.0",
  workflows: [LookupWorkflow],
  budgets: TEST_BUDGETS,
  providers: [MatrixModelProvider],
})
export class EvalMatrixApplication {}
