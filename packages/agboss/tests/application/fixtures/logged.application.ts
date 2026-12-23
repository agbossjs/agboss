import { Injectable } from "../../../src/components/decorators.js";
import { ApplicationContext } from "../../../src/flow/context/application-context.js";
import { Clock, RUNTIME_CLOCK } from "../../../src/infrastructure/clock.js";
import {
  IN_MEMORY_DATABASE,
  type InMemoryDatabase,
} from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { Window1Memory } from "../../helpers/window-memory.js";
import { Application } from "../../../src/application/application.js";
import {
  Budget,
  BudgetPeriod,
  BudgetScope,
  type BudgetHandler,
} from "../../../src/budgets/budget.js";
import { OwnerToolApproval } from "../../flow/fixtures/owner-approval.fixture.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Agent,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
} from "../../../src/index.js";
import { usd, type Usd, days } from "../../../src/units/index.js";
import { onStart } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import {
  SharedCheckpointSaver,
  SharedPausedExecutionRepository,
} from "../../helpers/shared-infrastructure.js";
import { RecordingCostLedgerRepository } from "./desks.application.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";

/**
 * #261 PR 6 — applications whose log the tests read (a `RecordingLogger` listed): the start log,
 * the assembly warnings (an in-memory ledger with tenant / application budgets, in-memory pauses
 * when a workflow can pause) and that no budget amount is read at start.
 */

/** How many times each budget's `maxSpend()` was called (the tests reset it). */
export const maxSpendCalls: string[] = [];

@Budget({
  name: "logged-application-budget",
  scope: BudgetScope.Application,
  period: BudgetPeriod.Day,
})
export class LoggedApplicationBudget implements BudgetHandler {
  maxSpend(): Usd {
    maxSpendCalls.push("application");
    return usd(100);
  }
}

@Budget({ name: "logged-tenant-budget", scope: BudgetScope.Tenant, period: BudgetPeriod.Month })
export class LoggedTenantBudget implements BudgetHandler {
  maxSpend(): Usd {
    maxSpendCalls.push("tenant");
    return usd(10);
  }
}

@Budget({ name: "logged-execution-budget", scope: BudgetScope.Execution })
export class LoggedExecutionBudget implements BudgetHandler {
  maxSpend(): Usd {
    maxSpendCalls.push("execution");
    return usd(1);
  }
}

const budgets = [LoggedApplicationBudget, LoggedTenantBudget, LoggedExecutionBudget];

export class NoteDto {
  @Text({ prompt: "the note" })
  text!: string;
}

/** A tool with an approval channel: its workflow can pause. */
@Tool({
  name: "send-note-tool",
  description: "Sends a note",
  effect: "read-only",
  approval: OwnerToolApproval,
  input: NoteDto,
  output: NoteDto,
})
export class SendNote {
  execute(input: NoteDto): Promise<NoteDto> {
    return Promise.resolve(input);
  }
}

@Agent({
  name: "scribe-agent",
  description: "Writes notes",
  prompt: inline("Write."),
  model: "test/scribe",
})
export class ScribeAgent {}

@Agent({
  name: "sender-agent",
  description: "Sends notes",
  prompt: inline("Send."),
  model: "test/sender",
  tools: [SendNote],
})
export class SenderAgent {}

@WorkflowStart({ name: "note-workflow-start", description: "A note", input: WorkflowStartTextDto })
export class NoteWorkflowStart {}

@WorkflowStart({
  name: "send-workflow-start",
  description: "A note to send",
  input: WorkflowStartTextDto,
})
export class SendWorkflowStart {}

@WorkflowFinish({
  name: "note-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
export class NoteWorkflowFinish {}

@WorkflowFinish({
  name: "sent-workflow-finish",
  description: "Sent",
  output: WorkflowFinishTextDto,
})
export class SentWorkflowFinish {}

/** One agent, no pause. */
@Workflow({
  name: "note-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000, temperature: 0 } },
  memory: Window1Memory,
  flow: [onStart(NoteWorkflowStart).toAgent(ScribeAgent).toFinish(NoteWorkflowFinish)],
})
export class NoteWorkflow {}

/** An agent whose tool waits for an approval: it can pause. */
@Workflow({
  name: "send-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000, temperature: 0 }, tools: { maxToolCalls: 2 } },
  memory: Window1Memory,
  flow: [onStart(SendWorkflowStart).toAgent(SenderAgent).toFinish(SentWorkflowFinish)],
})
export class SendWorkflow {}

/** Both workflows on the built-in in-memory infrastructure: both warnings. */
@Application({
  name: "logged-application",
  modelProvider: TestModelProvider,
  version: "2.3.0",
  workflows: [NoteWorkflow, SendWorkflow],
  providers: [RecordingLogger],
  budgets,
})
export class LoggedApplication {}

/** A root queue of its own: durable stores beside the built-in in-memory one are warned about (review 0.1.4, I-6). */
@Injectable({ deps: [RUNTIME_CLOCK, ApplicationContext, IN_MEMORY_DATABASE] })
class OwnRootQueue extends InMemoryRootExecutionQueueRepository {
  constructor(clock: Clock, context: ApplicationContext, database: InMemoryDatabase) {
    super(clock, context, database);
  }
}

/** The same on durable stores of its own: no warning. */
@Application({
  name: "durable-logged-application",
  modelProvider: TestModelProvider,
  version: "2.3.0",
  workflows: [NoteWorkflow, SendWorkflow],
  providers: [
    RecordingLogger,
    RecordingCostLedgerRepository,
    SharedPausedExecutionRepository,
    SharedCheckpointSaver,
    OwnRootQueue,
  ],
  budgets,
})
export class DurableLoggedApplication {}

/** No pause possible, in-memory ledger: only the ledger's warning. */
@Application({
  name: "note-logged-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [NoteWorkflow],
  providers: [RecordingLogger],
  budgets,
})
export class NoteLoggedApplication {}
