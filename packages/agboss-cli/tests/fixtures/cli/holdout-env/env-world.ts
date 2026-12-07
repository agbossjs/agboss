// The model providers of the hidden run's environment tests (#1468): which variables each declares, which of them the suite calls.
// Built on the drivers fixture (`AppChatModels`: `env("LLM_URL")`, `secret("LLM_KEY")` and a `secret("LLM_TOKEN")` header;
// `SingleModelProvider`: `secret("OR_KEY")`).
import {
  Application,
  defineEnv,
  env,
  Judge,
  JudgeChatModel,
  JudgeVerdict,
  secret,
  type InferEnv,
  type JudgeHandler,
  type JudgeInput,
} from "../../../../../agboss/src/index.js";
import { WorkflowFinishTextDto } from "../../../../../agboss/src/dto/index.js";
import {
  CircuitBreakerPolicy,
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  type ModelProviderHandler,
  type ModelProviderResponse,
} from "../../../../../agboss/src/models/index.js";
import { minutes, seconds } from "../../../../../agboss/src/units/index.js";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";
import {
  AppChatModels,
  FastWorkflow,
  OwnWorkflow,
  SingleModelProvider,
} from "../../../../../agboss/tests/models/fixtures/driver-providers.workflow.js";

export { AppChatModels, SingleModelProvider };

const common = {
  timeout: seconds(5),
  maxStreamDuration: minutes(5),
  cost: ModelCost.fromResponse(),
  circuitBreakerPolicy: CircuitBreakerPolicy.fixed({
    failureThreshold: 3,
    failureWindow: minutes(1),
    openDuration: seconds(30),
  }),
};

const driver = (name: string, apiKey: ReturnType<typeof secret>) => ({
  ...common,
  name,
  driver: OpenAiCompatibleDriver({ baseUrl: `http://${name}.test/v1`, apiKey }),
});

/** Listed, and called by no component and no judge. */
@ModelProvider(driver("unused-model-provider", secret("UNUSED_KEY")))
export class UnusedModelProvider {}

/** The model judge's own provider: a key and a URL of its own. */
@ModelProvider({
  ...common,
  name: "auditor-model-provider",
  driver: OpenAiCompatibleDriver({ baseUrl: env("AUDITOR_URL"), apiKey: secret("AUDITOR_KEY") }),
})
export class AuditorModelProvider {}

/** The provider an `@EvalSuite({ modelProvider })` names for its judges. */
@ModelProvider(driver("suite-model-provider", secret("SUITE_KEY")))
export class SuiteModelProvider {}

/** A provider that declares a variable another one declares as well. */
@ModelProvider(driver("twin-model-provider", secret("OR_KEY")))
export class TwinModelProvider {}

/** The last hop of a chain. */
@ModelProvider(driver("backup-model-provider", secret("BACKUP_KEY")))
export class BackupModelProvider {}

/** A provider whose calls fall back to `BackupModelProvider` when it is down. */
@ModelProvider({
  ...driver("primary-model-provider", secret("PRIMARY_KEY")),
  fallback: BackupModelProvider,
})
export class PrimaryModelProvider {}

const transportEnv = defineEnv({
  token: secret("TRANSPORT_TOKEN"),
  upstream: env("TRANSPORT_URL"),
});

/** A transport provider: it makes its own calls and reads its settings from a `defineEnv`, through `deps`. */
@ModelProvider({ ...common, name: "transport-model-provider", deps: [transportEnv] })
export class TransportModelProvider implements ModelProviderHandler {
  constructor(readonly config: InferEnv<typeof transportEnv>) {}

  complete(): Promise<ModelProviderResponse> {
    return Promise.resolve({
      text: this.config.upstream,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
  }
}

/** A model judge that names its provider. */
@Judge({
  maxModelCalls: 2,
  name: "own-provider-judge",
  description: "Grounded, by the auditor",
  model: "audit/model",
  modelProvider: AuditorModelProvider,
  output: WorkflowFinishTextDto,
  deps: [JudgeChatModel],
})
export class OwnProviderJudge implements JudgeHandler<WorkflowFinishTextDto> {
  constructor(private readonly judgeModel: JudgeChatModel) {}

  async judge({ output }: JudgeInput<WorkflowFinishTextDto>): Promise<JudgeVerdict> {
    return (await this.judgeModel.invoke(output.text)) === "yes"
      ? JudgeVerdict.passed()
      : JudgeVerdict.failed("no");
  }
}

/** A model judge that names none: the suite's provider, else the application's. */
@Judge({
  maxModelCalls: 2,
  name: "plain-model-judge",
  description: "Grounded",
  model: "audit/model",
  output: WorkflowFinishTextDto,
  deps: [JudgeChatModel],
})
export class PlainModelJudge implements JudgeHandler<WorkflowFinishTextDto> {
  constructor(private readonly judgeModel: JudgeChatModel) {}

  async judge({ output }: JudgeInput<WorkflowFinishTextDto>): Promise<JudgeVerdict> {
    return (await this.judgeModel.invoke(output.text)) === "yes"
      ? JudgeVerdict.passed()
      : JudgeVerdict.failed("no");
  }
}

/** A model judge on the twin provider. */
@Judge({
  maxModelCalls: 2,
  name: "twin-provider-judge",
  description: "Grounded, by the twin",
  model: "audit/model",
  modelProvider: TwinModelProvider,
  output: WorkflowFinishTextDto,
  deps: [JudgeChatModel],
})
export class TwinProviderJudge implements JudgeHandler<WorkflowFinishTextDto> {
  constructor(private readonly judgeModel: JudgeChatModel) {}

  async judge({ output }: JudgeInput<WorkflowFinishTextDto>): Promise<JudgeVerdict> {
    return (await this.judgeModel.invoke(output.text)) === "yes"
      ? JudgeVerdict.passed()
      : JudgeVerdict.failed("no");
  }
}

/** A code judge: it calls no model, so it needs no provider. */
@Judge({ name: "code-judge", description: "Always", output: WorkflowFinishTextDto })
export class CodeJudge implements JudgeHandler<WorkflowFinishTextDto> {
  judge(): JudgeVerdict {
    return JudgeVerdict.passed();
  }
}

const listed = [
  AppChatModels,
  SingleModelProvider,
  UnusedModelProvider,
  AuditorModelProvider,
  SuiteModelProvider,
  TwinModelProvider,
];

/** One workflow, whose agents take the application's provider (`AppChatModels`). */
@Application({
  name: "one-workflow-application",
  version: "1.0.0",
  workflows: [FastWorkflow],
  modelProvider: AppChatModels,
  providers: listed,
  budgets: TEST_BUDGETS,
})
export class OneWorkflowApplication {}

/** Two workflows: the first on `AppChatModels`, the second's agent names `SingleModelProvider`. */
@Application({
  name: "two-workflow-application",
  version: "1.0.0",
  workflows: [FastWorkflow, OwnWorkflow],
  modelProvider: AppChatModels,
  providers: listed,
  budgets: TEST_BUDGETS,
})
export class TwoWorkflowApplication {}

/** The only workflow's agent names its own provider: the application's (`AppChatModels`) serves no model use. */
@Application({
  name: "pinned-application",
  version: "1.0.0",
  workflows: [OwnWorkflow],
  modelProvider: AppChatModels,
  providers: listed,
  budgets: TEST_BUDGETS,
})
export class PinnedApplication {}

/** The only workflow's agent names its own provider, and the application names none. */
@Application({
  name: "no-default-application",
  version: "1.0.0",
  workflows: [OwnWorkflow],
  providers: listed,
  budgets: TEST_BUDGETS,
})
export class NoDefaultApplication {}

/** The application's provider falls back to another when it is down. */
@Application({
  name: "failover-application",
  version: "1.0.0",
  workflows: [FastWorkflow],
  modelProvider: PrimaryModelProvider,
  providers: [PrimaryModelProvider, BackupModelProvider],
  budgets: TEST_BUDGETS,
})
export class FailoverApplication {}

/** The application's provider is a transport. */
@Application({
  name: "transport-application",
  version: "1.0.0",
  workflows: [FastWorkflow],
  modelProvider: TransportModelProvider,
  providers: [TransportModelProvider],
  budgets: TEST_BUDGETS,
})
export class TransportApplication {}
