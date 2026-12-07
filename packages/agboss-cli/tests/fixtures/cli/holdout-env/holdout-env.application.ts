// The environment of the hidden run's child (#1468): an application that declares its model providers' variables under names of
// its own — a desk on `DESK_MODEL_TOKEN`, a model judge on a provider of its own (`AUDITOR_TOKEN`) and a provider nothing calls
// (`SPARE_TOKEN`). `declaredEnvOf` reads exactly the first two; the suite of one workflow is `eval-suites/desk.eval-suite.ts`.
import { secret } from "../../../../../agboss/src/environments/secret.js";
import {
  Application,
  Judge,
  JudgeChatModel,
  JudgeVerdict,
  type JudgeHandler,
  type JudgeInput,
} from "../../../../../agboss/src/index.js";
import { WorkflowFinishTextDto } from "../../../../../agboss/src/dto/index.js";
import {
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  PromptCaching,
  Reasoning,
} from "../../../../../agboss/src/models/index.js";
import { CircuitBreakerPolicy } from "../../../../../agboss/src/models/circuit-breaker-policy.js";
import { minutes, seconds } from "../../../../../agboss/src/units/index.js";
import { LookupWorkflow } from "../../../../../agboss/tests/flow/fixtures/evals.fixture.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";

const common = {
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 3,
    failureWindow: minutes(1),
    openDuration: seconds(30),
  }),
};

/** The provider the desk's models are served by. */
@ModelProvider({
  ...common,
  name: "desk-model-provider",
  driver: OpenAiCompatibleDriver({
    baseUrl: "http://desk.test/v1",
    apiKey: secret("DESK_MODEL_TOKEN"),
  }),
})
export class DeskModelProvider {}

/** The provider of the model judge: another vendor than the desk's, so the judge does not grade its own work. */
@ModelProvider({
  ...common,
  name: "auditor-model-provider",
  driver: OpenAiCompatibleDriver({
    baseUrl: "http://auditor.test/v1",
    apiKey: secret("AUDITOR_TOKEN"),
  }),
})
export class AuditorModelProvider {}

/** Listed, and called by nothing: its key is never the child's. */
@ModelProvider({
  ...common,
  name: "spare-model-provider",
  driver: OpenAiCompatibleDriver({
    baseUrl: "http://spare.test/v1",
    apiKey: secret("SPARE_TOKEN"),
  }),
})
export class SpareModelProvider {}

/** A model judge on the auditor's provider. */
@Judge({
  maxModelCalls: 2,
  name: "audit-judge",
  description: "The answer is grounded",
  model: "audit/model",
  modelProvider: AuditorModelProvider,
  output: WorkflowFinishTextDto,
  deps: [JudgeChatModel],
})
export class AuditJudge implements JudgeHandler<WorkflowFinishTextDto> {
  constructor(private readonly judgeModel: JudgeChatModel) {}

  async judge({ output }: JudgeInput<WorkflowFinishTextDto>): Promise<JudgeVerdict> {
    const answer = await this.judgeModel.invoke(`Is this grounded? ${output.text}`);
    return answer.trim() === "yes" ? JudgeVerdict.passed() : JudgeVerdict.failed("not grounded");
  }
}

@Application({
  name: "holdout-env-application",
  modelProvider: DeskModelProvider,
  version: "1.0.0",
  workflows: [LookupWorkflow],
  budgets: TEST_BUDGETS,
  providers: [DeskModelProvider, AuditorModelProvider, SpareModelProvider],
})
export class HoldoutEnvApplication {}
