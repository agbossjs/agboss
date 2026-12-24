import {
  Action,
  Agent,
  Application,
  Reflection,
  ReflectionService,
  TenantContext,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
} from "../../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import type { ReflectionPolicyConfig } from "../../../src/reflection/policy.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, minutes, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/**
 * #1664 — a support desk whose history is kept one minute, and a digest workflow of the same application whose read-only action
 * reads what the desk's runs left in the rollups through the injected `ReflectionService`.
 */

export class LookupDto {
  @Text({ prompt: "what to look up" })
  query!: string;
}

export class HitsDto {
  @Text()
  hits!: string;
}

@Tool({
  name: "lookup-tool",
  description: "Looks a question up",
  effect: "read-only",
  input: LookupDto,
  output: HitsDto,
})
export class LookupTool {
  execute({ query }: LookupDto): Promise<HitsDto> {
    return Promise.resolve({ hits: `hits for ${query}` });
  }
}

@Agent({
  name: "support-agent",
  description: "Answers a customer",
  prompt: inline("Answer the customer."),
  model: "test/chat",
  tools: [LookupTool],
  executionLimits: { loopPolicy: { identicalCalls: { remindAt: 2, failAt: 3 } } },
})
export class SupportAgent {}

@WorkflowStart({
  name: "support-workflow-start",
  description: "A question",
  input: WorkflowStartTextDto,
})
export class SupportWorkflowStart {}

@WorkflowFinish({
  name: "support-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class SupportWorkflowFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "support-workflow",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl: minutes(1),
  flow: [onStart(SupportWorkflowStart).toAgent(SupportAgent).toFinish(SupportWorkflowFinish)],
})
export class SupportWorkflow {}

@Action({
  name: "digest-action",
  description: "Says which places of the support workflow need a look",
  effect: "read-only",
  timeout: seconds(5),
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [ReflectionService],
})
export class DigestAction {
  constructor(private readonly reflection: ReflectionService) {}

  async execute({
    message,
  }: {
    readonly message: WorkflowStartTextDto;
  }): Promise<WorkflowFinishTextDto> {
    const request = { tenantId: message.text, workflow: "support-workflow" };
    // the runs of a test are few: a digest of a real application keeps the default of 20
    const { hotspots } = await this.reflection.detectHotspots(request, { minRuns: 1 });
    return { text: hotspots.map((one) => `${one.kind} at ${one.node ?? "-"}`).join(", ") };
  }
}

@WorkflowStart({
  name: "digest-workflow-start",
  description: "The tenant to look at",
  input: WorkflowStartTextDto,
})
export class DigestWorkflowStart {}

@WorkflowFinish({
  name: "digest-workflow-finish",
  description: "The digest",
  output: WorkflowFinishTextDto,
})
export class DigestWorkflowFinish {}

@Workflow({
  name: "digest-workflow",
  version: "1.0.0",
  runTtl: days(1),
  historyTtl: minutes(1),
  flow: [onStart(DigestWorkflowStart).toAction(DigestAction).toFinish(DigestWorkflowFinish)],
})
export class DigestWorkflow {}

const optionsOf = (name: string, reflection?: ReflectionPolicyConfig) => ({
  name,
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SupportWorkflow, DigestWorkflow],
  budgets: TEST_BUDGETS,
  // what the sweep deletes by; the workflows' `historyTtl` only says whether a history is kept at all
  retention: { executionRecords: minutes(1) },
  ...(reflection === undefined ? {} : { reflection }),
});

/** Names no policy: the default records. */
@Application(optionsOf("reflecting-application"))
export class ReflectingApplication {}

@Application(
  optionsOf(
    "short-reflecting-application",
    Reflection.periodic({ rollupTtl: days(2), anomalyTtl: days(1), anomalyReservoirPerBucket: 2 }),
  ),
)
export class ShortReflectingApplication {}

@Application(optionsOf("silent-application", Reflection.disabled()))
export class SilentApplication {}

@Application(optionsOf("no-ttl-application", Reflection.periodic({ rollupTtl: Ttl.None })))
export class NoTtlApplication {}

@Application({
  ...optionsOf("sqlite-reflecting-application", Reflection.periodic({ rollupTtl: days(2) })),
  storage: sqliteTestStorage(),
})
export class SqliteReflectingApplication {}

export class SupportTenantContext extends TenantContext {
  @Text()
  plan!: string;
}

/** Its tenants are many: every call names one. */
@Application({
  ...optionsOf("tenanted-reflecting-application"),
  tenantContext: SupportTenantContext,
})
export class TenantedReflectingApplication {}
