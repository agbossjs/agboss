/** An agent whose tools answer with the execution's own sensitive value, with a policy that looks for something else and with none. */
import {
  Agent,
  DatabaseStorage,
  ExecutionContext,
  FilePolicy,
  inline,
  Observer,
  PauseRespondent,
  PiiAction,
  PiiKind,
  PiiPolicy,
  secret,
  SqliteDriver,
  Tool,
  ToolApproval,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import type { Class } from "../../src/components/injection.js";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { FileSource, FileView, ModelFiles } from "../../src/files/model-files.js";
import { McpServer, McpServerClient } from "../../src/mcp/index.js";
import { InMemoryFileRepository } from "../../src/infrastructure/in-memory-file.repository.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours } from "../../src/units/index.js";
import { FetchedDto, inline as inlineFile } from "../files/reader.factory.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/** Whom the execution works for. */
export const CUSTOMER = "zoe-7";

const NOTE = `opened by ${CUSTOMER}, write to zoe@example.com`;

export class DeskExecutionContext extends ExecutionContext {
  @Text({ optional: true, sensitive: PiiAction.mask() })
  userId?: string;
}

@PiiPolicy({
  name: "emails-pii-policy",
  description: "Hides emails",
  rules: [PiiKind.Email.mask()],
})
class EmailsPiiPolicy {}

export class TicketDto {
  @Text()
  note!: string;
}

/** What the next ticket waits for, as a process that is stuck in it. */
export const lever = { stall: undefined as (() => Promise<void>) | undefined };

@Tool({
  name: "ticket-tool",
  description: "Reads the ticket",
  effect: "read-only",
  input: WorkflowStartTextDto,
  output: TicketDto,
})
export class TicketTool {
  async execute(): Promise<TicketDto> {
    const { stall } = lever;
    lever.stall = undefined;
    await stall?.();
    return { note: NOTE };
  }
}

const crmTools = { lookup: { input: WorkflowStartTextDto, output: TicketDto } };

/** A CRM over MCP, stubbed in the tests. */
@McpServer({
  name: "crm",
  transport: McpTransport.Stdio,
  command: process.execPath,
  args: [],
  effect: "reads",
  tools: crmTools,
})
export class CrmServer extends McpServerClient<typeof crmTools> {}

/** What the CRM's server answers. */
export const CRM_ANSWER: TicketDto = { note: NOTE };

@Tool({
  name: "crm-tool",
  description: "Reads the customer's card",
  effect: "read-only",
  input: WorkflowStartTextDto,
  output: TicketDto,
  deps: [CrmServer],
})
export class CrmTool {
  constructor(private readonly server: CrmServer) {}

  execute(query: WorkflowStartTextDto): Promise<TicketDto> {
    return this.server.call("lookup", query);
  }
}

/** A file's name is told in the tool's message, its text in one of its own: each has its own mask. */
const FILE_NAME = `letter of ${CUSTOMER}.txt`;

@Tool({
  name: "letter-tool",
  description: "Fetches the customer's letter",
  effect: "read-only",
  input: WorkflowStartTextDto,
  output: FetchedDto,
})
export class LetterTool {
  execute(): Promise<FetchedDto> {
    return Promise.resolve({ file: inlineFile(Buffer.from(NOTE), "text/plain", FILE_NAME) });
  }
}

@ToolApproval({
  name: "refund-tool-approval",
  description: "A person approves each refund",
  respondent: PauseRespondent.Owner,
  timeout: days(1),
})
class RefundToolApproval {}

/** Runs in the pass that resumes the execution. */
@Tool({
  name: "refund-tool",
  description: "Refunds the ticket",
  effect: "read-only",
  approval: RefundToolApproval,
  input: WorkflowStartTextDto,
  output: TicketDto,
})
export class RefundTool {
  execute(): Promise<TicketDto> {
    return Promise.resolve({ note: NOTE });
  }
}

@Agent({
  name: "ticket-agent",
  description: "Reads tickets",
  prompt: inline("Read the ticket."),
  model: "test/ticket",
  tools: [TicketTool, CrmTool, LetterTool, RefundTool],
  files: ModelFiles.of({ sources: [FileSource.ToolResults], views: [FileView.Transcription] }),
})
export class TicketAgent {}

@WorkflowStart({
  name: "ticket-workflow-start",
  description: "A question",
  input: WorkflowStartTextDto,
})
export class TicketStart {}

@WorkflowFinish({
  name: "ticket-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
class TicketFinish {}

@FilePolicy({ name: "ticket-file-policy", ttl: hours(24) })
class TicketFilePolicy {}

@Workflow({
  name: "ticket-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  filePolicy: TicketFilePolicy,
  flow: [onStart(TicketStart).toAgent(TicketAgent).toFinish(TicketFinish)],
  defaults: { models: { maxTokens: 1000, temperature: 0 }, tools: { maxToolCalls: 3 } },
})
class TicketWorkflow {}

/** Its checkpoints are sealed. */
@DatabaseStorage({
  name: "ticket-storage",
  driver: SqliteDriver({ path: ":memory:" }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
  piiSecret: secret("PII_APP_KEY"),
})
class TicketStorage {}

/** What the observers were told, by hook. */
export const told: { readonly hook: string; readonly event: unknown }[] = [];

const tell = (hook: string, event: unknown): void => {
  told.push({ hook, event });
};

@Observer()
export class DeskObserver {
  onExecutionStart(event: unknown): void {
    tell("start", event);
  }
  onExecutionPause(event: unknown): void {
    tell("pause", event);
  }
  onExecutionResume(event: unknown): void {
    tell("resume", event);
  }
  onExecutionEnd(event: unknown): void {
    tell("end", event);
  }
  onExecutionStop(event: unknown): void {
    tell("stop", event);
  }
  onExecutionCancel(event: unknown): void {
    tell("cancel", event);
  }
  onExecutionError(event: unknown): void {
    tell("error", event);
  }
  onAgentStart(event: unknown): void {
    tell("agent-start", event);
  }
  onAgentEnd(event: unknown): void {
    tell("agent-end", event);
  }
  onModelStart(event: unknown): void {
    tell("model-start", event);
  }
  onModelEnd(event: unknown): void {
    tell("model-end", event);
  }
  onToolStart(event: unknown): void {
    tell("tool-start", event);
  }
  onToolEnd(event: unknown): void {
    tell("tool-end", event);
  }
  onChannelStart(event: unknown): void {
    tell("channel-start", event);
  }
  onChannelEnd(event: unknown): void {
    tell("channel-end", event);
  }
}

/** The desk under these policies, its history kept. */
const ticketDesk = (
  name: string,
  piiPolicies: readonly Class[],
  storage: Class = TicketStorage,
): Class => {
  @Application({
    name,
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows: [TicketWorkflow],
    executionContext: DeskExecutionContext,
    providers: [InMemoryFileRepository],
    observers: [DeskObserver],
    storage,
    piiPolicies: [...piiPolicies],
    budgets: TEST_BUDGETS,
    retention: { executionRecords: hours(24) },
  })
  class TicketApplication {}
  return TicketApplication;
};

export const PolicyDesk = ticketDesk("policy-desk-application", [EmailsPiiPolicy]);
export const PlainDesk = ticketDesk("plain-desk-application", []);
/** On the test's own file (`sqliteFilePerTest`): its instances share the stores. */
export const SharedDesk = ticketDesk(
  "shared-desk-application",
  [],
  sqliteTestStorage({ keyed: false, pii: { secret: "PII_APP_KEY" } }),
);
