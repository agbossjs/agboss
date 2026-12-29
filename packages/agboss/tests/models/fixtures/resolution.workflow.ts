import { Window1Memory } from "../../helpers/window-memory.js";
import {
  Agent,
  CompactionStrategy,
  Memory,
  Ttl,
  DecidedBy,
  Injectable,
  Judge,
  JudgeChatModel,
  Router,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  JudgeVerdict,
  type JudgeHandler,
  inline,
} from "../../../src/index.js";
import { PromptInjectionGuardrail } from "../../fixtures/guardrails.js";
import {
  PlainTextDto,
  WorkflowFinishTextDto,
  WorkflowStartTextDto,
} from "../../../src/dto/index.js";
import { Application } from "../../../src/application/application.js";
import { onStart, toAgent } from "../../helpers/flow.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import {} from "../../../src/models/index.js";
import {
  LocalMirrorModelProvider,
  LocalModelProvider,
  TestDecisionsProvider,
} from "../providers.fixture.js";
import { seconds, days } from "../../../src/units/index.js";

/**
 * #266: every model of an application resolves to exactly one of its model providers by `serves` —
 * every kind of model use (agents, model routers, the default router, guards, compaction, judges).
 */

@Judge({
  maxModelCalls: 4,
  name: "nowhere-judge",
  model: "nowhere/judge",
  output: PlainTextDto,
  deps: [JudgeChatModel],
})
export class NowhereJudge implements JudgeHandler<PlainTextDto> {
  judge(): Promise<JudgeVerdict> {
    return Promise.resolve(JudgeVerdict.passed());
  }
}

@Agent({
  name: "nowhere-agent",
  prompt: inline("Answer."),
  description: "Answers on a model no listed provider serves",
  model: "nowhere/agent",
  judges: [NowhereJudge],
})
export class NowhereAgent {}

@Agent({
  name: "local-agent",
  prompt: inline("Answer."),
  description: "Answers on the local server",
  model: "local/llama",
  modelProvider: LocalModelProvider,
})
export class LocalAgent {}

@WorkflowStart({
  name: "resolution-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
export class ResolutionStart {}

@WorkflowFinish({
  name: "resolution-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class ResolutionFinish {}

@Router({
  name: "nowhere-router",
  description: "Picks the agent, on a chat model no listed provider serves",
  decidedBy: DecidedBy.Model,
  prompt: inline("Pick who answers."),
  model: "nowhere/router",
  input: { message: WorkflowStartTextDto },
  routes: [{ prompt: "Anything", target: NowhereAgent }],
})
export class NowhereRouter {}

/** A compaction on a model no listed provider serves (#120 PR 3). */
@Memory({
  name: "nowhere-memory",
  description: "Summarises on a model nobody serves",
  ttl: Ttl.Forever,
  keptHistory: { maxTurns: 1000 },
  uncompactedTurns: 1,
  turnsBetweenCompactions: 2,
  compaction: {
    strategy: CompactionStrategy.SummaryQueue,
    model: "nowhere/compaction",
    summaryQueueLength: 1,
    summaryMaxTokens: 200,
  },
})
export class NowhereMemory {}

/** Every kind of model use, none served by the local providers. */
@Workflow({
  name: "every-kind-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ResolutionStart)
      .toRouter(NowhereRouter)
      .onRoute(toAgent(NowhereAgent)
        .toFinish(ResolutionFinish)),
  ],
  defaults: {
    actions: { timeout: seconds(30) },
    models: { temperature: 0, maxTokens: 1000 },
    router: { model: "nowhere/default-router" },
    guardrail: { model: "nowhere/guardrail" },
  },
  memory: NowhereMemory,
  guardrails: [PromptInjectionGuardrail],
})
export class EveryKindWorkflow {}

/** Only the local server is listed, and nothing names it: no model has a provider. */
@Application({
  name: "every-kind-application",
  version: "1.0.0",
  workflows: [EveryKindWorkflow],
  providers: [LocalModelProvider],
  budgets: TEST_BUDGETS,
})
export class EveryKindApplication {}

@WorkflowStart({
  name: "local-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
export class LocalStart {}

/** One agent on `local/llama`, named for the local provider: what a local application serves. */
@Workflow({
  name: "local-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(LocalStart)
    .toAgent(LocalAgent)
    .toFinish(ResolutionFinish)],
  defaults: {
    actions: { timeout: seconds(30) },
    models: { temperature: 0, maxTokens: 1000 },
  },
  memory: Window1Memory,
})
export class LocalWorkflow {}

/** The local server and its mirror are both listed: the agent names the local one, so neither is ambiguous. */
@Application({
  name: "mirrored-application",
  version: "1.0.0",
  workflows: [LocalWorkflow],
  providers: [LocalModelProvider, LocalMirrorModelProvider, TestDecisionsProvider],
  budgets: TEST_BUDGETS,
})
export class MirroredApplication {}

/** Lists no model provider: the local agent's provider is not listed. */
@Application({
  name: "built-in-application",
  version: "1.0.0",
  workflows: [LocalWorkflow],
  budgets: TEST_BUDGETS,
})
export class BuiltInApplication {}

/** Lists only the local server, the one its agent names. */
@Application({
  name: "local-only-application",
  version: "1.0.0",
  workflows: [LocalWorkflow],
  providers: [LocalModelProvider],
  modelProvider: LocalModelProvider,
  budgets: TEST_BUDGETS,
})
export class LocalOnlyApplication {}

@Injectable()
export class NotInfrastructure {}

/** A model provider in a workflow's providers: infrastructure is the application's. */
@Workflow({
  name: "misplaced-provider-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(LocalStart)
    .toAgent(LocalAgent)
    .toFinish(ResolutionFinish)],
  defaults: {
    actions: { timeout: seconds(30) },
    models: { temperature: 0, maxTokens: 1000 },
  },
  memory: Window1Memory,
  providers: [NotInfrastructure, LocalModelProvider],
})
export class MisplacedProviderWorkflow {}

@Application({
  name: "misplaced-provider-application",
  version: "1.0.0",
  workflows: [MisplacedProviderWorkflow],
  budgets: TEST_BUDGETS,
})
export class MisplacedProviderApplication {}
