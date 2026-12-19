import {
  Agent,
  Channel,
  Injectable,
  PauseRespondent,
  Tool,
  ToolApproval,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import type { ChannelAsk, ChannelPollAsk } from "../../src/channels/channel-handler.js";
import {
  ChannelInterpretation,
  ChannelInterpreter,
} from "../../src/channels/channel-interpreter.js";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import type { AnswerPermissionContext } from "../../src/channels/pause-contexts.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import type { ToolCallApprovalDecisionDto } from "../../src/dto/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, minutes, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/**
 * #1520 — a refund approval answered NAT-free: the channel's `poll()` reads what a person did at its vendor (a button, a
 * comment) and returns it with the person the vendor verified. The test scripts what the vendor holds (`vendor`), the
 * target's `permitAnswer` lets through only the ids in `vendor.allowed`, and a free-text reply is read by a code
 * interpreter. One application on SQLite, with the key an actor is anonymised under and the history kept.
 */

/** What the vendor holds, scripted per test: the next poll's outcome, and who may answer. */
export const vendor = {
  /** What the next polls return, one entry each; the last repeats. */
  script: [] as (() => unknown)[],
  asked: [] as ChannelPollAsk<PolledRefundToolApproval>[],
  sent: [] as ChannelAsk<PolledRefundToolApproval>[],
  allowed: new Set<string>(),
  /** What `permitAnswer` was asked with: who, as the core handed it on. */
  permitted: [] as unknown[],
  refunded: [] as string[],
};

export function resetVendor(): void {
  vendor.script = [];
  vendor.asked.length = 0;
  vendor.sent.length = 0;
  vendor.allowed = new Set(["github:octocat"]);
  vendor.permitted.length = 0;
  vendor.refunded.length = 0;
}

export class PolledRefundDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}

export class PolledRefundDoneDto {
  @Text()
  status!: string;
}

/** A reply is read as approve / refuse; anything else is not understood. */
@ChannelInterpreter({
  name: "polled-refund-channel-interpreter",
  description: "Reads approve or refuse",
})
export class PolledRefundInterpreter {
  interpret(input: { readonly reply: string }): ChannelInterpretation<ToolCallApprovalDecisionDto> {
    const said = input.reply.trim().toLowerCase();
    if (said === "approve") return ChannelInterpretation.understood({ approved: true });
    if (said === "refuse") return ChannelInterpretation.understood({ approved: false });
    return ChannelInterpretation.notUnderstood("say approve or refuse");
  }
}

@ToolApproval({
  name: "polled-refund-tool-approval",
  description: "Approves refunds at the vendor; only allowed people may",
  input: PolledRefundDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(4),
  channelInterpreter: PolledRefundInterpreter,
})
export class PolledRefundToolApproval {
  permitAnswer(ctx: AnswerPermissionContext<PolledRefundToolApproval>): boolean {
    vendor.permitted.push(ctx.actor);
    return ctx.actor !== undefined && vendor.allowed.has(ctx.actor.id);
  }

  /** An operator may shorten the wait (the deadline race of the tests). */
  permitTimeoutChange(): boolean {
    return true;
  }
}

@Channel({
  name: "polled-refund-channel",
  description: "Posts the refund at the vendor and polls who answered",
  target: PolledRefundToolApproval,
  ttl: days(7),
  timeout: seconds(15),
  pollInterval: minutes(2),
  maxPollInterval: minutes(10),
})
export class PolledRefundChannel {
  send(
    ask: ChannelAsk<PolledRefundToolApproval>,
  ): Promise<ChannelOutcome<PolledRefundToolApproval>> {
    vendor.sent.push(ask);
    return Promise.resolve(ChannelOutcome.awaitReply({ externalRef: "issue-7" }));
  }

  poll(ask: ChannelPollAsk<PolledRefundToolApproval>): Promise<unknown> {
    vendor.asked.push(ask);
    const step = vendor.script[Math.min(vendor.asked.length - 1, vendor.script.length - 1)];
    return Promise.resolve(step === undefined ? ChannelOutcome.awaitReply() : step());
  }
}

@Injectable()
export class PolledRefunds {}

@Tool({
  name: "polled-refund-tool",
  description: "Refunds an order",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: PolledRefundDto,
  output: PolledRefundDoneDto,
  approval: PolledRefundToolApproval,
})
export class PolledRefundTool {
  execute({ orderId }: PolledRefundDto): Promise<PolledRefundDoneDto> {
    vendor.refunded.push(orderId);
    return Promise.resolve({ status: `refunded ${orderId}` });
  }
}

@Agent({
  name: "polled-clerk-agent",
  prompt: "./clerk.prompt.md",
  description: "Refunds orders",
  model: "test/clerk",
  tools: [PolledRefundTool],
})
export class PolledClerkAgent {}

@WorkflowStart({
  name: "polled-start-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
export class PolledStart {}

@WorkflowFinish({
  name: "polled-finish-workflow-finish",
  description: "The reply",
  output: WorkflowFinishTextDto,
})
export class PolledFinish {}

@Workflow({
  name: "polled-refund-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(PolledStart).toAgent(PolledClerkAgent).toFinish(PolledFinish)],
  defaults: {
    actions: { timeout: seconds(30) },
    models: { maxTokens: 1000, temperature: 0 },
    tools: { maxToolCalls: 2 },
  },
})
export class PolledRefundWorkflow {}

@Application({
  name: "poll-actor-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({ anonymisation: "AGBOSS_SQLITE_TEST_ANONYMISATION" }),
  workflows: [PolledRefundWorkflow],
  budgets: TEST_BUDGETS,
  channels: [PolledRefundChannel],
  retention: { executionRecords: hours(24) },
})
export class PollActorApplication {}
