import { Window2Memory } from "../../helpers/window-memory.js";
import { Channel, Tool } from "../../../src/components/decorators.js";
import { inline, ToolApproval, PauseRespondent, Ttl } from "../../../src/index.js";
import { type ChannelAsk } from "../../../src/channels/channel-handler.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { ChannelInterpreter } from "../../../src/channels/channel-interpreter.js";
import { Integer, Text, WorkflowFinishTextDto } from "../../../src/dto/index.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { Application } from "../../../src/application/application.js";
import { days, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "./budgets.js";
import { WorkflowStartTextDto } from "./dtos.js";
import { onStart } from "./paths.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

/**
 * #1656 — a `@ToolApproval` that names no `input` gates any tool: a ledger clerk's approval of a
 * booking, read by a chat-model interpreter. What the channel was asked and what the tool did is in
 * `ledgerDesk`.
 */

export class BookingDto {
  @Text({ prompt: "the account booked" })
  account!: string;

  @Integer({ prompt: "the amount in cents", min: 1 })
  amountCents!: number;
}

export class BookedDto {
  @Text()
  status!: string;
}

export const ledgerDesk = {
  asks: [] as ChannelAsk<AnyToolApproval>[],
  bookings: [] as BookingDto[],
};

export function resetLedgerDesk(): void {
  for (const list of Object.values(ledgerDesk)) list.length = 0;
}

@ChannelInterpreter({
  name: "any-tool-reply-interpreter",
  description: "Reads a clerk's free-text reply to an approval of any tool",
  model: "test/any-tool-reader",
  prompt: inline("The clerk answered an approval request."),
})
export class AnyToolReplyInterpreter {}

/** No `input`: the approval gates any tool. */
@ToolApproval({
  name: "any-tool-approval",
  description: "A clerk approves any tool",
  respondent: PauseRespondent.Delegate,
  timeout: days(365),
  channelInterpreter: AnyToolReplyInterpreter,
})
export class AnyToolApproval {}

@Channel({
  name: "ledger-desk-approval-channel",
  description: "Asks the ledger clerk",
  target: AnyToolApproval,
  ttl: days(1),
})
export class LedgerDeskApprovalChannel {
  send(ask: ChannelAsk<AnyToolApproval>): Promise<ChannelOutcome<AnyToolApproval>> {
    ledgerDesk.asks.push(ask);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Tool({
  name: "book-entry-tool",
  description: "Books a ledger entry",
  effect: "read-only",
  input: BookingDto,
  output: BookedDto,
  approval: AnyToolApproval,
})
export class BookEntryTool {
  execute(input: BookingDto): Promise<BookedDto> {
    ledgerDesk.bookings.push(input);
    return Promise.resolve({ status: `booked ${input.account} ${String(input.amountCents)}` });
  }
}

@Agent({
  name: "ledger-agent",
  description: "Books entries",
  prompt: inline("Do what is asked."),
  model: "test/ledger",
  input: { message: WorkflowStartTextDto },
  tools: [BookEntryTool],
})
export class LedgerAgent {}

@WorkflowStart({
  name: "ledger-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
export class LedgerWorkflowStart {}

@WorkflowFinish({
  name: "ledger-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class LedgerWorkflowFinish {}

@Workflow({
  name: "ledger-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(LedgerWorkflowStart)
    .toAgent(LedgerAgent)
    .toFinish(LedgerWorkflowFinish)],
  defaults: {
    models: { maxTokens: 1000 },
    actions: { timeout: seconds(30) },
    tools: { maxToolCalls: 3 },
  },
  memory: Window2Memory,
})
export class LedgerWorkflow {}

@Application({
  name: "ledger-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [LedgerWorkflow],
  budgets: TEST_BUDGETS,
  providers: [LedgerDeskApprovalChannel],
})
export class LedgerApplication {}
