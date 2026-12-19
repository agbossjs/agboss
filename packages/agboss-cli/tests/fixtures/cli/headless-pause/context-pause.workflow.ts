import {
  Action,
  Application,
  Channel,
  ChannelOutcome,
  ExecutionContext,
  ExternalTask,
  PauseRespondent,
  TenantContext,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "@agboss/core";
import {
  Bool,
  Integer,
  Text,
  WorkflowFinishTextDto,
  WorkflowStartTextDto,
} from "@agboss/core/dto";
import { TestModelProvider } from "../../../../../agboss/src/testing/test-model-provider.js";
import { days, seconds } from "@agboss/core/units";
import { TEST_BUDGETS } from "../../../../../agboss/tests/flow/fixtures/budgets.js";
import { onStart } from "../../../../../agboss/tests/flow/fixtures/paths.js";

/**
 * #998 PR 2: an application declaring custom `TenantContext` and `ExecutionContext` subclasses,
 * exercising `--tenant <id|json>`, `--execution <json>`, and `--owner <ownerId>` across `agboss run`
 * and `agboss run --pause`.
 */

export class TieredTenantContext extends TenantContext {
  @Text()
  tier!: string;
}

export class RequestExecutionContext extends ExecutionContext {
  @Text()
  requestId!: string;
}

export class ContextAskDto {
  @Text({ prompt: "item" })
  item!: string;
}

export class ContextDecisionDto {
  @Bool({ prompt: "approved" })
  approved!: boolean;

  @Integer({ prompt: "limit", min: 0 })
  limitUsd!: number;
}

export class ContextReceiptDto {
  @Text({ prompt: "item" })
  item!: string;

  @Bool({ prompt: "approved" })
  approved!: boolean;

  @Integer({ prompt: "limit", min: 0 })
  limitUsd!: number;

  @Text({ prompt: "tenant id" })
  tenantId!: string;

  @Text({ prompt: "tenant tier" })
  tier!: string;

  @Text({ prompt: "execution request id" })
  requestId!: string;

  @Text({ prompt: "thread owner" })
  owner!: string;
}

@ExternalTask({
  name: "context-limit-external-task",
  description: "Pauses inside a custom tenant and execution context",
  input: ContextAskDto,
  output: ContextDecisionDto,
  respondent: PauseRespondent.Owner,
  timeout: days(30),
})
export class ContextLimitExternalTask {}

@Channel({
  name: "context-limit-channel",
  description: "Waits for the owner",
  target: ContextLimitExternalTask,
  ttl: days(1),
})
export class ContextLimitChannel {
  send(): Promise<ChannelOutcome<ContextLimitExternalTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Action({
  timeout: seconds(30),
  name: "context-echo-action",
  description: "Reads custom tenant and execution contexts",
  effect: "read-only",
  deps: [TieredTenantContext, RequestExecutionContext],
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
export class ContextEchoAction {
  constructor(
    private readonly tenantContext: TieredTenantContext,
    private readonly executionContext: RequestExecutionContext,
  ) {}

  execute(input: { readonly message: WorkflowStartTextDto }): Promise<WorkflowFinishTextDto> {
    const owner = this.executionContext.ownerId ?? "anon";
    return Promise.resolve({
      text: `${this.tenantContext.tenantId}:${this.tenantContext.tier}:${this.executionContext.requestId}:${owner}:${input.message.text}`,
    });
  }
}

@Action({
  timeout: seconds(30),
  name: "context-receipt-action",
  description: "Reads custom contexts after a pause resumes",
  effect: "read-only",
  deps: [TieredTenantContext, RequestExecutionContext],
  input: { ask: ContextAskDto, decision: ContextDecisionDto },
  output: ContextReceiptDto,
})
export class ContextReceiptAction {
  constructor(
    private readonly tenantContext: TieredTenantContext,
    private readonly executionContext: RequestExecutionContext,
  ) {}

  execute(input: {
    readonly ask: ContextAskDto;
    readonly decision: ContextDecisionDto;
  }): Promise<ContextReceiptDto> {
    return Promise.resolve({
      item: input.ask.item,
      approved: input.decision.approved,
      limitUsd: input.decision.limitUsd,
      tenantId: this.tenantContext.tenantId,
      tier: this.tenantContext.tier,
      requestId: this.executionContext.requestId,
      owner: this.executionContext.ownerId ?? "anon",
    });
  }
}

@WorkflowStart({
  name: "context-echo-workflow-start",
  description: "Echoes custom contexts",
  input: WorkflowStartTextDto,
})
export class ContextEchoWorkflowStart {}

@WorkflowFinish({
  name: "context-echo-workflow-finish",
  description: "Echoed custom contexts",
  output: WorkflowFinishTextDto,
})
export class ContextEchoWorkflowFinish {}

@WorkflowStart({
  name: "context-pause-workflow-start",
  description: "Pauses with custom contexts",
  input: ContextAskDto,
})
export class ContextPauseWorkflowStart {}

@WorkflowFinish({
  name: "context-pause-workflow-finish",
  description: "Resumed with custom contexts",
  output: ContextReceiptDto,
})
export class ContextPauseWorkflowFinish {}

@Workflow({
  name: "context-pause-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(ContextEchoWorkflowStart)
      .toAction(ContextEchoAction)
      .toFinish(ContextEchoWorkflowFinish),
    onStart(ContextPauseWorkflowStart)
      .toExternalTask(ContextLimitExternalTask)
      .toAction(ContextReceiptAction)
      .toFinish(ContextPauseWorkflowFinish),
  ],
})
export class ContextPauseWorkflow {}

@Application({
  name: "context-pause-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  tenantContext: TieredTenantContext,
  executionContext: RequestExecutionContext,
  workflows: [ContextPauseWorkflow],
  budgets: TEST_BUDGETS,
  channels: [ContextLimitChannel],
})
export class ContextPauseApplication {}
