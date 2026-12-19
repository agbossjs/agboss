import { Window2Memory } from "../../helpers/window-memory.js";
import { Channel, Injectable, Tool } from "../../../src/components/decorators.js";
import {
  ToolCallDecision,
  ToolInterceptor,
  type ToolCallContext,
  inline,
  ToolApproval,
  PauseRespondent,
  Ttl,
} from "../../../src/index.js";
import { type ChannelAsk } from "../../../src/channels/channel-handler.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import {
  ChannelInterpretation,
  ChannelInterpreter,
} from "../../../src/channels/channel-interpreter.js";
import { Integer, Text, WorkflowFinishTextDto } from "../../../src/dto/index.js";
import { ExecutionContext } from "../../../src/flow/context/execution-context.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { listOf } from "../../../src/flow/dto-wrappers.js";
import type { InputOf, OutputOf } from "../../../src/flow/generated-types.js";
import type { ActionHandler } from "../../../src/flow/handlers.js";
import { Application } from "../../../src/application/application.js";
import { PiiPolicy } from "../../../src/pii/pii-policy.decorator.js";
import { PiiKind } from "../../../src/pii/index.js";
import { minutes, days } from "../../../src/units/index.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import { InMemoryCostLedgerRepository } from "../../../src/infrastructure/cost-ledger.repository.js";
import { TEST_BUDGETS } from "./budgets.js";
import { WorkflowStartTextDto } from "./dtos.js";
import { onStart, toWorkflow } from "./paths.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { TestDecisionsModelProvider } from "../../../src/testing/test-model-provider.js";
import { seconds } from "../../../src/units/index.js";

/**
 * #267 PR 3 — free-text replies: a payout approved by a finance desk that passes the manager's
 * words as they are (a model interpreter reads them), an expense confirmed by the thread's owner
 * through buttons whose value is a small JSON (a code interpreter reads it), and a transfer whose
 * role names no interpreter. What the channels were sent and the tools did is in `replyDesk`.
 * #267 PR 4 (S124): a deposit return approved by a clerk whose words a decision model (Jev) reads — approve /
 * refuse only — and a batch of requests, one treasury child per line, whose children pause.
 */

export class PayoutRequestDto {
  @Text({ prompt: "who is paid" })
  payee!: string;

  @Integer({ prompt: "the amount in cents", min: 1 })
  amountCents!: number;
}

export class ExpenseRequestDto {
  @Text({ prompt: "what the expense is for" })
  purpose!: string;
}

export class DepositReturnDto {
  @Text({ prompt: "the lease whose deposit is returned" })
  leaseId!: string;
}

export class TransferRequestDto {
  @Text({ prompt: "the account to transfer to" })
  account!: string;
}

export class ReplyDeskDoneDto {
  @Text()
  status!: string;
}

/** What the channels were sent and what the tools did, across the instances of a test. */
export const replyDesk = {
  asks: [] as ChannelAsk<PayoutToolApproval>[],
  confirmations: [] as ChannelAsk<ExpenseToolApproval>[],
  transfers: [] as ChannelAsk<TransferToolApproval>[],
  depositAsks: [] as ChannelAsk<DepositToolApproval>[],
  deposits: [] as string[],
  payouts: [] as PayoutRequestDto[],
  expenses: [] as string[],
  /** What the expense interpreter's `ExecutionContext` read: the pause's execution and step. */
  readings: [] as ExpenseReading[],
};

/** One reading of an expense reply as its interpreter's execution context saw it. */
export interface ExpenseReading {
  readonly tenantId: string;
  readonly ownerId: string | undefined;
  readonly nodeId: string;
  readonly callId: string | undefined;
}

/** The application's stores, seen by the tests (an instance shares them with the others). */
export const replyStores = {
  pauses: [] as InMemoryPausedExecutionRepository[],
  ledgers: [] as InMemoryCostLedgerRepository[],
};

export function resetReplyDesk(): void {
  for (const list of Object.values(replyDesk)) list.length = 0;
  for (const list of Object.values(replyStores)) list.length = 0;
}

@Injectable()
export class SeenTreasuryPausedExecutionRepository extends InMemoryPausedExecutionRepository {
  constructor() {
    super();
    replyStores.pauses.push(this);
  }
}

@Injectable()
export class SeenTreasuryCostLedgerRepository extends InMemoryCostLedgerRepository {
  constructor() {
    super();
    replyStores.ledgers.push(this);
  }
}

/** The pause store of the test (the first instance's). */
export function treasuryPauses(): InMemoryPausedExecutionRepository {
  const [store] = replyStores.pauses;
  if (store === undefined) throw new Error("the application has not started");
  return store;
}

/** The cost ledger of the test (the first instance's). */
export function treasuryLedger(): InMemoryCostLedgerRepository {
  const [ledger] = replyStores.ledgers;
  if (ledger === undefined) throw new Error("the application has not started");
  return ledger;
}

/** Reads a manager's words on a payout: approve, refuse, or approve a changed amount. */
@ChannelInterpreter({
  name: "payout-reply-interpreter",
  description: "Turns a finance manager's free-text reply into a payout decision",
  model: "test/payout-reader",
  prompt: inline(
    "The manager answered a payout approval in free text. " +
      "Decide approve / refuse and any changed amount.",
  ),
})
export class PayoutReplyInterpreter {}

/** Reads a clerk's words on a deposit return on a decision model: approve or refuse, nothing more (S124 a). */
@ChannelInterpreter({
  name: "deposit-reply-interpreter",
  description: "Reads whether a clerk's free-text reply approves a deposit return",
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("The clerk answered a deposit return."),
})
export class DepositReplyInterpreter {}

/** #1324 (24.1): an interpreter with the default name (`refund-channel-interpreter`), found by its kind. */
@ChannelInterpreter({
  description: "Reads a refund decision from a free-text reply",
  model: "test/refund-reader",
  prompt: inline("The agent answered a refund approval in free text."),
})
export class RefundChannelInterpreter {}

/** #1324 (24.1): an interpreter named by hand, with no `interpreter` suffix at all. */
@ChannelInterpreter({
  name: "refund-reader",
  description: "Reads a refund decision from a free-text reply, named by hand",
  model: "test/refund-reader",
  prompt: inline("The agent answered a refund approval in free text."),
})
export class NamedRefundReader {}

/** The expense buttons' values, as the chat app sends them back: `{"approved":true}`, … */
@Injectable()
export class ExpenseButtonCodes {
  /** A button's value read; another JSON value is not understood; a text that is no JSON crashes. */
  interpretationOf(value: string): ChannelInterpretation<OutputOf<ExpenseReplyInterpreter>> {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || !("approved" in parsed))
      return ChannelInterpretation.notUnderstood(`not an expense button: ${value}`);
    return ChannelInterpretation.understood({ approved: parsed.approved === true });
  }
}

/** Reads the owner's button value with the expense codes (S124 b: an outcome, never a throw). */
@ChannelInterpreter({
  name: "expense-reply-interpreter",
  description: "Turns an expense button's value into a decision",
  deps: [ExecutionContext, ExpenseButtonCodes],
})
export class ExpenseReplyInterpreter {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly expenseButtonCodes: ExpenseButtonCodes,
  ) {}

  interpret(
    input: InputOf<ExpenseReplyInterpreter>,
  ): ChannelInterpretation<OutputOf<ExpenseReplyInterpreter>> {
    const { tenant, ownerId, step } = this.executionContext;
    const { nodeId, callId } = step;
    replyDesk.readings.push({ tenantId: tenant.tenantId, ownerId, nodeId, callId });
    return this.expenseButtonCodes.interpretationOf(input.reply);
  }
}

@ToolApproval({
  name: "payout-tool-approval",
  description: "Approves payouts",
  input: PayoutRequestDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(365),
  channelInterpreter: PayoutReplyInterpreter,
})
export class PayoutToolApproval {}

@ToolApproval({
  name: "expense-tool-approval",
  description: "The thread's owner confirms an expense",
  input: ExpenseRequestDto,
  respondent: PauseRespondent.Owner,
  timeout: days(365),
  channelInterpreter: ExpenseReplyInterpreter,
})
export class ExpenseToolApproval {}

@ToolApproval({
  name: "deposit-tool-approval",
  description: "A clerk approves deposit returns",
  input: DepositReturnDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(365),
  channelInterpreter: DepositReplyInterpreter,
})
export class DepositToolApproval {}

@ToolApproval({
  name: "transfer-tool-approval",
  description: "Approves transfers (typed decisions only)",
  input: TransferRequestDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(365),
})
export class TransferToolApproval {}

@Channel({
  name: "desk-payout-approval-channel",
  description: "Asks the finance desk",
  target: PayoutToolApproval,
  ttl: days(1),
})
export class DeskPayoutApprovalChannel {
  send(ask: ChannelAsk<PayoutToolApproval>): Promise<ChannelOutcome<PayoutToolApproval>> {
    replyDesk.asks.push(ask);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Channel({
  name: "button-expense-approval-channel",
  description: "Shows the owner two buttons",
  target: ExpenseToolApproval,
  ttl: days(1),
})
export class ButtonExpenseApprovalChannel {
  send(ask: ChannelAsk<ExpenseToolApproval>): Promise<ChannelOutcome<ExpenseToolApproval>> {
    replyDesk.confirmations.push(ask);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Channel({
  name: "desk-deposit-approval-channel",
  description: "Asks the clerk on duty",
  target: DepositToolApproval,
  ttl: days(1),
})
export class DeskDepositApprovalChannel {
  send(ask: ChannelAsk<DepositToolApproval>): Promise<ChannelOutcome<DepositToolApproval>> {
    replyDesk.depositAsks.push(ask);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Channel({
  name: "desk-transfer-approval-channel",
  description: "Asks the treasury desk",
  target: TransferToolApproval,
  ttl: days(1),
})
export class DeskTransferApprovalChannel {
  send(ask: ChannelAsk<TransferToolApproval>): Promise<ChannelOutcome<TransferToolApproval>> {
    replyDesk.transfers.push(ask);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

/** The treasury's own limit on a payout (#688): no approval — read from a reply or not — pays more. */
export const PAYOUT_LIMIT_CENTS = 150_000;

/**
 * The semantic rule a reply interpreter does not enforce (#688): a tool interceptor on the call as
 * it runs — after the approval, with any correction a reply made — blocks a payout above the limit.
 */
@ToolInterceptor({
  name: "payout-limit-tool-interceptor",
  description: "Blocks a payout above the treasury's limit, whoever approved it",
})
export class PayoutLimitToolInterceptor {
  beforeAnyTool(call: ToolCallContext): ToolCallDecision {
    const { input } = call;
    const amount =
      typeof input === "object" && input !== null && "amountCents" in input ? input.amountCents : 0;
    return typeof amount === "number" && amount > PAYOUT_LIMIT_CENTS
      ? ToolCallDecision.block(`a payout above ${String(PAYOUT_LIMIT_CENTS)} cents`)
      : ToolCallDecision.allow();
  }
}

@Tool({
  name: "pay-out-tool",
  description: "Pays a payee",
  effect: "read-only",
  input: PayoutRequestDto,
  output: ReplyDeskDoneDto,
  approval: PayoutToolApproval,
  toolInterceptors: [PayoutLimitToolInterceptor],
})
export class PayOutTool {
  execute(input: PayoutRequestDto): Promise<ReplyDeskDoneDto> {
    replyDesk.payouts.push(input);
    return Promise.resolve({ status: `paid ${input.payee} ${String(input.amountCents)}` });
  }
}

@Tool({
  name: "book-expense-tool",
  description: "Books an expense",
  effect: "read-only",
  input: ExpenseRequestDto,
  output: ReplyDeskDoneDto,
  approval: ExpenseToolApproval,
})
export class BookExpenseTool {
  execute({ purpose }: ExpenseRequestDto): Promise<ReplyDeskDoneDto> {
    replyDesk.expenses.push(purpose);
    return Promise.resolve({ status: `booked ${purpose}` });
  }
}

@Tool({
  name: "return-deposit-tool",
  description: "Returns a deposit",
  effect: "read-only",
  input: DepositReturnDto,
  output: ReplyDeskDoneDto,
  approval: DepositToolApproval,
})
export class ReturnDepositTool {
  execute({ leaseId }: DepositReturnDto): Promise<ReplyDeskDoneDto> {
    replyDesk.deposits.push(leaseId);
    return Promise.resolve({ status: `returned the deposit of ${leaseId}` });
  }
}

@Tool({
  name: "transfer-tool",
  description: "Transfers money",
  effect: "read-only",
  input: TransferRequestDto,
  output: ReplyDeskDoneDto,
  approval: TransferToolApproval,
})
export class TransferTool {
  execute({ account }: TransferRequestDto): Promise<ReplyDeskDoneDto> {
    return Promise.resolve({ status: `transferred to ${account}` });
  }
}

@Agent({
  name: "treasurer-agent",
  description: "Pays, books and transfers",
  prompt: inline("Do what is asked."),
  model: "test/treasurer",
  input: { message: WorkflowStartTextDto },
  tools: [PayOutTool, BookExpenseTool, TransferTool, ReturnDepositTool],
})
export class TreasurerAgent {}

@WorkflowStart({
  name: "treasury-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
export class TreasuryWorkflowStart {}

@WorkflowFinish({
  name: "treasury-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class TreasuryWorkflowFinish {}

@Workflow({
  name: "treasury-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(TreasuryWorkflowStart)
    .toAgent(TreasurerAgent)
    .toFinish(TreasuryWorkflowFinish)],
  defaults: {
    models: { maxTokens: 1000 },
    actions: { timeout: seconds(30) },
    tools: { maxToolCalls: 3 },
  },
  memory: Window2Memory,
  providers: [ExpenseButtonCodes],
})
export class TreasuryWorkflow {}

@WorkflowStart({
  name: "treasury-desk-workflow-start",
  description: "A request handed to the treasury as a child workflow",
  input: WorkflowStartTextDto,
})
export class TreasuryDeskWorkflowStart {}

@WorkflowFinish({
  name: "treasury-desk-workflow-finish",
  description: "The treasury's answer",
  output: WorkflowFinishTextDto,
})
export class TreasuryDeskWorkflowFinish {}

/** The treasury as a child (#263): its pauses are read in the child's execution frame. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "treasury-desk-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(TreasuryDeskWorkflowStart)
      .toWorkflow(TreasuryWorkflow)
      .toFinish(TreasuryDeskWorkflowFinish),
  ],
})
export class TreasuryDeskWorkflow {}

@WorkflowStart({
  name: "treasury-batch-workflow-start",
  description: "Several requests, one per line",
  input: WorkflowStartTextDto,
})
export class TreasuryBatchWorkflowStart {}

@Action({
  timeout: seconds(30),
  name: "split-requests-action",
  description: "One request per line",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: listOf(WorkflowStartTextDto),
})
export class SplitRequestsAction implements ActionHandler<SplitRequestsAction> {
  execute(input: InputOf<SplitRequestsAction>): Promise<OutputOf<SplitRequestsAction>> {
    return Promise.resolve(input.message.text.split("\n")
      .map((text) => ({ text })));
  }
}

@Agent({
  name: "batch-summary-agent",
  description: "Sums the treasury's answers up",
  prompt: inline("Sum the answers up."),
  model: "test/batch-summary",
  input: { answers: listOf(WorkflowFinishTextDto) },
})
export class BatchSummaryAgent {}

@WorkflowFinish({
  name: "treasury-batch-workflow-finish",
  description: "The batch's answer",
  output: WorkflowFinishTextDto,
})
export class TreasuryBatchWorkflowFinish {}

/** One treasury child per line (#263): each child's pauses are its own record's (#267 S124 c). */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "treasury-batch-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [
    onStart(TreasuryBatchWorkflowStart)
      .toAction(SplitRequestsAction)
      .forEachItem(toWorkflow(TreasuryWorkflow), { takeFirst: 3, maxConcurrency: 2 })
      .join()
      .toAgent(BatchSummaryAgent)
      .toFinish(TreasuryBatchWorkflowFinish),
  ],
})
export class TreasuryBatchWorkflow {}

/** The decisions' e-mail addresses are hidden from logs, traces and records. */
@PiiPolicy({
  name: "treasury-pii-policy",
  description: "Hides e-mail addresses, and phone numbers behind tokens",
  rules: [PiiKind.Email.mask(), PiiKind.Phone.tokenize()],
})
export class TreasuryPiiPolicy {}

export const treasuryChannels = [
  DeskPayoutApprovalChannel,
  ButtonExpenseApprovalChannel,
  DeskTransferApprovalChannel,
  DeskDepositApprovalChannel,
  SeenTreasuryPausedExecutionRepository,
  SeenTreasuryCostLedgerRepository,
];

@Application({
  name: "treasury-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [TreasuryWorkflow, TreasuryDeskWorkflow, TreasuryBatchWorkflow],
  budgets: TEST_BUDGETS,
  providers: treasuryChannels,
  piiPolicies: [TreasuryPiiPolicy],
})
export class TreasuryApplication {}

/** The same, its resolved pause records kept five minutes only (#267 S107). */
@Application({
  name: "brief-treasury-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [TreasuryWorkflow],
  budgets: TEST_BUDGETS,
  providers: treasuryChannels,
  retention: { pauseRecords: minutes(5) },
})
export class BriefTreasuryApplication {}
