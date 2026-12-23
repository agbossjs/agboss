/** The PII test application (#120): a support agent with an email tool, policies on every level. */
import {
  Agent,
  ExecutionContext,
  Injectable,
  PiiAction,
  PiiGroup,
  PiiKind,
  PiiPolicy,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  secret,
  type PiiMatch,
  type PiiPolicyHandler,
  type PiiRefusal,
  inline,
  Ttl,
} from "../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { DatabaseStorage } from "../../src/storage/index.js";
import { defineStorageDriver, StorageRole } from "../../src/stores/index.js";
import { hours, days } from "../../src/units/index.js";
import { Application } from "../../src/application/application.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { usd } from "../../src/units/index.js";
import { seconds } from "../../src/units/index.js";

/** The variable the test key is read from. */
export const PII_KEY_VARIABLE = "PII_TEST_PSEUDONYM_KEY";

@PiiPolicy({
  name: "contact-pii-policy",
  description: "Hides contact details from models",
  rules: [PiiKind.Email.tokenize(), PiiKind.Phone.mask({ keepLast: 2 })],
  secret: secret(PII_KEY_VARIABLE),
})
export class ContactPiiPolicy {}

@PiiPolicy({
  name: "card-pii-policy",
  description: "Refuses card numbers",
  rules: [PiiKind.CardNumber.block()],
  secret: secret(PII_KEY_VARIABLE),
})
export class CardPiiPolicy implements PiiRefusal {
  refusal(kind: PiiKind): string {
    return `Please do not send a ${kind.id}.`;
  }
}

@PiiPolicy({
  name: "government-pii-policy",
  description: "Hides government ids",
  rules: [PiiGroup.Government.mask()],
  secret: secret(PII_KEY_VARIABLE),
})
export class GovernmentPiiPolicy {}

/** The employee ids a directory knows: a project's own detector (S61). */
@Injectable()
export class EmployeeDirectory {
  readonly ids = ["EMP-0042"];
}

@PiiPolicy({
  name: "employee-id-pii-policy",
  action: PiiAction.mask(),
  deps: [EmployeeDirectory],
})
export class EmployeeIdPiiPolicy implements PiiPolicyHandler {
  constructor(private readonly directory: EmployeeDirectory) {}

  findMatches(text: string): readonly PiiMatch[] {
    return this.directory.ids.flatMap((id) => {
      const start = text.indexOf(id);
      return start < 0 ? [] : [{ start, end: start + id.length }];
    });
  }
}

/** What the email tool was called with, and what it adds to its result. */
@Injectable()
export class Outbox {
  readonly sent: string[] = [];
  note = "";
}

export class EmailSend {
  @Text({ prompt: "the address" })
  to!: string;

  @Text({ prompt: "the body" })
  body!: string;
}

export class EmailSent {
  @Text({ prompt: "what happened" })
  status!: string;

  @Text({ prompt: "the account", sensitive: PiiAction.tokenize() })
  account!: string;
}

@Tool({
  name: "send-email-tool",
  description: "Sends an email",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: EmailSend,
  output: EmailSent,
  deps: [Outbox, ExecutionContext],
})
export class SendEmail {
  constructor(
    private readonly outbox: Outbox,
    private readonly executionContext: ExecutionContext,
  ) {}

  execute({ to, body }: EmailSend): Promise<EmailSent> {
    this.executionContext.signal.throwIfAborted();
    this.outbox.sent.push(to);
    const status = `sent to ${to}: ${body}${this.outbox.note}`;
    return Promise.resolve({ status, account: "ACC-77" });
  }
}

@Agent({
  name: "support-agent",
  description: "Answers customers",
  prompt: inline("Answer the customer."),
  model: "test/support",
  tools: [SendEmail],
})
export class SupportAgent {}

@Agent({
  name: "open-agent",
  description: "Sees contact details",
  prompt: inline("Answer the customer."),
  model: "test/open",
  excludePiiPolicies: [ContactPiiPolicy],
})
export class OpenAgent {}

@WorkflowStart({
  name: "pii-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
export class PiiStart {}

@WorkflowFinish({
  name: "pii-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class PiiFinish {}

@WorkflowStart({
  name: "open-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
export class OpenStart {}

@WorkflowFinish({
  name: "open-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class OpenFinish {}

const defaults = {
  actions: { timeout: seconds(30) },
  models: { maxTokens: 1000, temperature: 0 },
  tools: { maxToolCalls: 3 },
} as const;

@Workflow({
  name: "pii-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(PiiStart).toAgent(SupportAgent).toFinish(PiiFinish)],
  defaults,
  piiPolicies: [CardPiiPolicy, EmployeeIdPiiPolicy],
  providers: [Outbox, EmployeeDirectory],
})
export class PiiWorkflow {}

@Workflow({
  name: "open-workflow",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(OpenStart).toAgent(OpenAgent).toFinish(OpenFinish)],
  defaults,
})
export class OpenWorkflow {}

/** In-memory stores with the application's PII key in a variable (a test's tokens need a key, #1301). */
@DatabaseStorage({
  driver: defineStorageDriver({
    role: StorageRole.Database,
    backend: "in-memory",
    describes: "in memory",
    settings: { kind: "in-memory" },
    providers: [],
  }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
  piiSecret: secret("PII_APP_KEY"),
})
export class PiiAppStorage {}

@Application({
  name: "pii-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [PiiWorkflow, OpenWorkflow],
  piiPolicies: [ContactPiiPolicy, GovernmentPiiPolicy],
  budgets: TEST_BUDGETS,
  storage: PiiAppStorage,
})
export class PiiApplication {}
