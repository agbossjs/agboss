import {
  Action,
  Application,
  Channel,
  ChannelInterpretation,
  ChannelInterpreter,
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
import { onStart, toExternalTask } from "../../../../../agboss/tests/flow/fixtures/paths.js";

/**
 * #998 PR 2 AC2, Decisions 112 & 147: a multi-start, $0 offline application with default in-memory
 * stores — exercises `.agboss/cli.sqlite`, `--ephemeral`, `--tenant`, `--owner`, Owner pauses
 * (`--decision` and `--reply` through a code `@ChannelInterpreter`), Delegate channel pauses
 * (`--answered-by` and local CLI `pauseId` exposure while library `app.execute` hides it), and
 * parallel two-branch pauses.
 */

export class LimitAskDto {
  @Text({ prompt: "the item requested" })
  item!: string;
}

export class LimitAnswerDto {
  @Bool({ prompt: "whether the purchase is approved" })
  approved!: boolean;

  @Integer({ prompt: "the approved USD limit", min: 0 })
  limitUsd!: number;
}

export class FirstLimitAnswerDto {
  @Integer({ prompt: "the first branch USD limit", min: 0 })
  firstLimitUsd!: number;
}

export class SecondLimitAnswerDto {
  @Integer({ prompt: "the second branch USD limit", min: 0 })
  secondLimitUsd!: number;
}

export class LimitReceiptDto {
  @Text({ prompt: "the item requested" })
  item!: string;

  @Bool({ prompt: "whether approved" })
  approved!: boolean;

  @Integer({ prompt: "approved limit", min: 0 })
  limitUsd!: number;

  @Text({ prompt: "tenant id" })
  tenantId!: string;

  @Text({ prompt: "thread owner or none" })
  owner!: string;
}

export class ParallelReceiptDto {
  @Text({ prompt: "the item requested" })
  item!: string;

  @Integer({ prompt: "first branch limit", min: 0 })
  firstLimitUsd!: number;

  @Integer({ prompt: "second branch limit", min: 0 })
  secondLimitUsd!: number;
}

@ChannelInterpreter({
  name: "limit-reply-channel-interpreter",
  description: "Reads 'approve <usd>' or 'decline' in code",
})
export class LimitReplyChannelInterpreter {
  interpret(input: { readonly reply: string }): ChannelInterpretation<LimitAnswerDto> {
    const trimmed = input.reply.trim();
    if (trimmed === "decline") {
      return ChannelInterpretation.understood({ approved: false, limitUsd: 0 });
    }
    const match = /^approve\s+(\d+)$/u.exec(trimmed);
    if (match?.[1] !== undefined) {
      return ChannelInterpretation.understood({
        approved: true,
        limitUsd: Number(match[1]),
      });
    }
    return ChannelInterpretation.notUnderstood("expected 'approve <usd>' or 'decline'");
  }
}

@ExternalTask({
  name: "owner-limit-external-task",
  description: "Asks the thread owner for a purchase limit",
  input: LimitAskDto,
  output: LimitAnswerDto,
  respondent: PauseRespondent.Owner,
  channelInterpreter: LimitReplyChannelInterpreter,
  timeout: days(30),
})
export class OwnerLimitExternalTask {}

@Channel({
  name: "owner-limit-channel",
  description: "Waits for the owner",
  target: OwnerLimitExternalTask,
  ttl: days(1),
})
export class OwnerLimitChannel {
  send(): Promise<ChannelOutcome<OwnerLimitExternalTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@ExternalTask({
  name: "delegate-limit-external-task",
  description: "Asks an external channel delegate for a purchase limit",
  input: LimitAskDto,
  output: LimitAnswerDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(30),
})
export class DelegateLimitExternalTask {
  assign(): readonly string[] {
    return ["ops-queue"];
  }
}

@Channel({
  name: "delegate-limit-channel",
  description: "Posts to the ops queue and waits for a delegate",
  target: DelegateLimitExternalTask,
  ttl: days(1),
})
export class DelegateLimitChannel {
  send(): Promise<ChannelOutcome<DelegateLimitExternalTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply({ externalRef: "ticket-9" }));
  }
}

@ExternalTask({
  name: "first-branch-external-task",
  description: "First parallel branch external task",
  input: LimitAskDto,
  output: FirstLimitAnswerDto,
  respondent: PauseRespondent.Owner,
  timeout: days(30),
})
export class FirstBranchExternalTask {}

@Channel({
  name: "first-branch-channel",
  description: "Waits for the owner on the first branch",
  target: FirstBranchExternalTask,
  ttl: days(1),
})
export class FirstBranchChannel {
  send(): Promise<ChannelOutcome<FirstBranchExternalTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@ExternalTask({
  name: "second-branch-external-task",
  description: "Second parallel branch external task",
  input: LimitAskDto,
  output: SecondLimitAnswerDto,
  respondent: PauseRespondent.Owner,
  timeout: days(30),
})
export class SecondBranchExternalTask {}

@Channel({
  name: "second-branch-channel",
  description: "Waits for the owner on the second branch",
  target: SecondBranchExternalTask,
  ttl: days(1),
})
export class SecondBranchChannel {
  send(): Promise<ChannelOutcome<SecondBranchExternalTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Action({
  timeout: seconds(30),
  name: "echo-turn-action",
  description: "Echoes tenant, owner and message text",
  effect: "read-only",
  deps: [TenantContext, ExecutionContext],
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
export class EchoTurnAction {
  constructor(
    private readonly tenantContext: TenantContext,
    private readonly executionContext: ExecutionContext,
  ) {}

  execute(input: { readonly message: WorkflowStartTextDto }): Promise<WorkflowFinishTextDto> {
    const owner = this.executionContext.ownerId ?? "anon";
    return Promise.resolve({
      text: `${this.tenantContext.tenantId}:${owner}:${input.message.text}`,
    });
  }
}

@Action({
  timeout: seconds(30),
  name: "owner-limit-receipt-action",
  description: "Combines the owner ask, pause answer, tenant and owner",
  effect: "read-only",
  deps: [TenantContext, ExecutionContext],
  input: { ask: LimitAskDto, answer: LimitAnswerDto },
  output: LimitReceiptDto,
})
export class OwnerLimitReceiptAction {
  constructor(
    private readonly tenantContext: TenantContext,
    private readonly executionContext: ExecutionContext,
  ) {}

  execute(input: {
    readonly ask: LimitAskDto;
    readonly answer: LimitAnswerDto;
  }): Promise<LimitReceiptDto> {
    return Promise.resolve({
      item: input.ask.item,
      approved: input.answer.approved,
      limitUsd: input.answer.limitUsd,
      tenantId: this.tenantContext.tenantId,
      owner: this.executionContext.ownerId ?? "anon",
    });
  }
}

@Action({
  timeout: seconds(30),
  name: "delegate-limit-receipt-action",
  description: "Combines the delegate ask, pause answer, tenant and owner",
  effect: "read-only",
  deps: [TenantContext, ExecutionContext],
  input: { ask: LimitAskDto, answer: LimitAnswerDto },
  output: LimitReceiptDto,
})
export class DelegateLimitReceiptAction {
  constructor(
    private readonly tenantContext: TenantContext,
    private readonly executionContext: ExecutionContext,
  ) {}

  execute(input: {
    readonly ask: LimitAskDto;
    readonly answer: LimitAnswerDto;
  }): Promise<LimitReceiptDto> {
    return Promise.resolve({
      item: input.ask.item,
      approved: input.answer.approved,
      limitUsd: input.answer.limitUsd,
      tenantId: this.tenantContext.tenantId,
      owner: this.executionContext.ownerId ?? "anon",
    });
  }
}

@Action({
  timeout: seconds(30),
  name: "parallel-receipt-action",
  description: "Combines both parallel pause branches",
  effect: "read-only",
  input: { ask: LimitAskDto, first: FirstLimitAnswerDto, second: SecondLimitAnswerDto },
  output: ParallelReceiptDto,
})
export class ParallelReceiptAction {
  execute(input: {
    readonly ask: LimitAskDto;
    readonly first: FirstLimitAnswerDto;
    readonly second: SecondLimitAnswerDto;
  }): Promise<ParallelReceiptDto> {
    return Promise.resolve({
      item: input.ask.item,
      firstLimitUsd: input.first.firstLimitUsd,
      secondLimitUsd: input.second.secondLimitUsd,
    });
  }
}

@WorkflowStart({
  name: "echo-turn-workflow-start",
  description: "Echoes a turn on a thread",
  input: WorkflowStartTextDto,
})
export class EchoTurnWorkflowStart {}

@WorkflowFinish({
  name: "echo-turn-workflow-finish",
  description: "Echoed turn",
  output: WorkflowFinishTextDto,
})
export class EchoTurnWorkflowFinish {}

@WorkflowStart({
  name: "owner-limit-workflow-start",
  description: "Pauses for an owner decision",
  input: LimitAskDto,
})
export class OwnerLimitWorkflowStart {}

@WorkflowStart({
  name: "delegate-limit-workflow-start",
  description: "Pauses for a channel delegate decision",
  input: LimitAskDto,
})
export class DelegateLimitWorkflowStart {}

@WorkflowFinish({
  name: "limit-receipt-workflow-finish",
  description: "The completed purchase limit receipt",
  output: LimitReceiptDto,
})
export class LimitReceiptWorkflowFinish {}

@WorkflowStart({
  name: "parallel-limit-workflow-start",
  description: "Pauses on two branches at once",
  input: LimitAskDto,
})
export class ParallelLimitWorkflowStart {}

@WorkflowFinish({
  name: "parallel-limit-workflow-finish",
  description: "Both parallel branches answered",
  output: ParallelReceiptDto,
})
export class ParallelLimitWorkflowFinish {}

@Workflow({
  name: "echo-turn-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(EchoTurnWorkflowStart)
      .toAction(EchoTurnAction)
      .toFinish(EchoTurnWorkflowFinish),
  ],
})
export class EchoTurnWorkflow {}

@Workflow({
  name: "limit-pause-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(OwnerLimitWorkflowStart)
      .toExternalTask(OwnerLimitExternalTask)
      .toAction(OwnerLimitReceiptAction)
      .toFinish(LimitReceiptWorkflowFinish),
    onStart(DelegateLimitWorkflowStart)
      .toExternalTask(DelegateLimitExternalTask)
      .toAction(DelegateLimitReceiptAction)
      .toFinish(LimitReceiptWorkflowFinish),
    onStart(ParallelLimitWorkflowStart)
      .inParallel([
        toExternalTask(FirstBranchExternalTask),
        toExternalTask(SecondBranchExternalTask),
      ])
      .join()
      .toAction(ParallelReceiptAction)
      .toFinish(ParallelLimitWorkflowFinish),
  ],
})
export class LimitPauseWorkflow {}

@Application({
  name: "headless-pause-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [EchoTurnWorkflow, LimitPauseWorkflow],
  budgets: TEST_BUDGETS,
  channels: [OwnerLimitChannel, DelegateLimitChannel, FirstBranchChannel, SecondBranchChannel],
  providers: [LimitReplyChannelInterpreter],
})
export class HeadlessPauseApplication {}
