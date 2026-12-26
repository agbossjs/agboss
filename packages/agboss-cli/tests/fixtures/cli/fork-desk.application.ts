import {
  Action,
  Agent,
  Application,
  Channel,
  ChannelOutcome,
  ExternalTask,
  Injectable,
  inline,
  PauseRespondent,
  PiiAction,
  PiiKind,
  PiiPolicy,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "@agboss/core";
import { Bool, Text, WorkflowFinishTextDto } from "@agboss/core/dto";
import { days, hours, seconds } from "@agboss/core/units";
import { TEST_BUDGETS } from "../../../../agboss/tests/flow/fixtures/budgets.js";
import { onStart } from "../../../../agboss/tests/helpers/flow.js";
import { sqliteTestStorage } from "../../../../agboss/tests/infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { StreamModelProvider } from "./stream-model-provider.js";

/**
 * #1621: what `agboss executions fork` is tried on — a ticket that is filed (a write), then answered by an agent; and one
 * that waits for a person first. The holder's name and any e-mail are masked in what is kept.
 */

/** How often a ticket was filed for real. */
export const filed: string[] = [];

export class ForkTicketDto {
  @Text({ prompt: "what the customer wrote" })
  note!: string;

  @Text({ prompt: "the customer", sensitive: PiiAction.tokenize(), optional: true })
  holder?: string;
}

export class ForkFiledDto {
  @Text({ prompt: "the number the ticket is filed under" })
  number!: string;
}

export class ForkConsentDto {
  @Bool({ prompt: "whether it may be answered" })
  approved!: boolean;
}

@Injectable({ effect: "writes-external" })
export class TicketArchive {
  file(note: string): string {
    filed.push(note);
    return `T-${String(filed.length)}`;
  }
}

@Action({
  name: "file-ticket-action",
  description: "Files the ticket",
  effect: "at-least-once",
  reason: "a second copy in the archive is harmless",
  timeout: seconds(30),
  input: { ticket: ForkTicketDto },
  output: ForkFiledDto,
  deps: [TicketArchive],
})
export class FileTicketAction {
  constructor(private readonly archive: TicketArchive) {}

  execute({ ticket }: { readonly ticket: ForkTicketDto }): ForkFiledDto {
    return { number: this.archive.file(ticket.note) };
  }
}

@Agent({
  name: "writer-agent",
  description: "Answers a filed ticket",
  prompt: inline("Answer the customer."),
  model: "stream/model",
  input: { ticket: ForkTicketDto, filed: ForkFiledDto },
})
export class WriterAgent {}

@ExternalTask({
  name: "consent-external-task",
  description: "Asks a manager whether the ticket may be answered",
  input: ForkTicketDto,
  output: ForkConsentDto,
  respondent: PauseRespondent.Delegate,
  timeout: days(2),
})
export class ConsentExternalTask {}

@Channel({
  name: "consent-channel",
  description: "Asks the manager",
  target: ConsentExternalTask,
  ttl: days(2),
})
export class ConsentChannel {
  send(): Promise<ChannelOutcome<ConsentExternalTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@Agent({
  name: "closer-agent",
  description: "Answers a ticket a manager let through",
  prompt: inline("Close the ticket."),
  model: "stream/model",
  input: { ticket: ForkTicketDto, consent: ForkConsentDto },
})
export class CloserAgent {}

@Agent({
  name: "first-draft-agent",
  description: "Drafts an answer",
  prompt: inline("Draft an answer."),
  model: "stream/model",
  input: { ticket: ForkTicketDto },
  output: ForkFiledDto,
})
export class FirstDraftAgent {}

@Agent({
  name: "polish-draft-agent",
  description: "Polishes the drafted answer",
  prompt: inline("Polish the draft."),
  model: "stream/model",
  input: { draft: ForkFiledDto },
})
export class PolishDraftAgent {}

@WorkflowStart({
  name: "budget-workflow-start",
  description: "A two-step ticket for budget cap checks",
  input: ForkTicketDto,
})
export class BudgetStart {}

@WorkflowStart({ name: "ticket-workflow-start", description: "A ticket", input: ForkTicketDto })
export class TicketStart {}

@WorkflowStart({
  name: "guarded-workflow-start",
  description: "A ticket that needs consent",
  input: ForkTicketDto,
})
export class GuardedStart {}

@WorkflowFinish({
  name: "ticket-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class TicketFinish {}

@Workflow({
  name: "ticket-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
  flow: [
    onStart(TicketStart).toAction(FileTicketAction).toAgent(WriterAgent).toFinish(TicketFinish),
    onStart(GuardedStart)
      .toExternalTask(ConsentExternalTask)
      .toAgent(CloserAgent)
      .toFinish(TicketFinish),
    onStart(BudgetStart).toAgent(FirstDraftAgent).toAgent(PolishDraftAgent).toFinish(TicketFinish),
  ],
})
export class TicketWorkflow {}

@PiiPolicy({
  name: "ticket-email-pii-policy",
  description: "Hides e-mail addresses in what is stored and reported",
  rules: [PiiKind.Email.tokenize()],
})
export class TicketEmailPiiPolicy {}

@Application({
  name: "fork-desk-application",
  version: "1.0.0",
  modelProvider: StreamModelProvider,
  retention: { executionRecords: hours(24) },
  storage: sqliteTestStorage({ pii: { secret: "AGBOSS_FORK_TEST_PII" } }),
  workflows: [TicketWorkflow],
  providers: [ConsentChannel],
  budgets: TEST_BUDGETS,
  piiPolicies: [TicketEmailPiiPolicy],
})
export class ForkDeskApplication {}
