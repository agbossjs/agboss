/** The application's PII key (#120): one token per value on every instance. */
import { hours, days } from "../../src/units/index.js";
import {
  Agent,
  DatabaseStorage,
  SqliteDriver,
  ExecutionContext,
  PiiAction,
  PiiKind,
  PiiPolicy,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  secret,
  type PiiMatch,
  type PiiPolicyHandler,
  inline,
  Ttl,
} from "../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { Application } from "../../src/application/application.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { EmployeeDirectory, PII_KEY_VARIABLE } from "./pii.fixture.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";

/** Who the execution talks to: a token field of the context (the built-in author is masked one-way). */
export class KeyedExecutionContext extends ExecutionContext {
  @Text({ optional: true, sensitive: PiiAction.tokenize() })
  userId?: string;
}

/** Employee ids by token: a project's detector, with the application's key. */
@PiiPolicy({
  name: "employee-token-pii-policy",
  action: PiiAction.tokenize(),
  deps: [EmployeeDirectory],
})
export class EmployeeTokenPiiPolicy implements PiiPolicyHandler {
  constructor(private readonly directory: EmployeeDirectory) {}

  findMatches(text: string): readonly PiiMatch[] {
    return this.directory.ids.flatMap((id) => {
      const start = text.indexOf(id);
      return start < 0 ? [] : [{ start, end: start + id.length }];
    });
  }
}

/** Emails by token with its own key: the policy's key wins over the application's. */
@PiiPolicy({
  name: "own-key-pii-policy",
  description: "Emails, with a key of its own",
  rules: [PiiKind.Email.tokenize()],
  secret: secret(PII_KEY_VARIABLE),
})
export class OwnKeyPiiPolicy {}

/** Phones by token without a key: the application's. */
@PiiPolicy({
  name: "app-key-pii-policy",
  description: "Phones, with the application's key",
  rules: [PiiKind.Phone.tokenize()],
})
export class AppKeyPiiPolicy {}

@Agent({
  name: "keyed-agent",
  description: "Answers",
  prompt: inline("Answer."),
  model: "test/keyed",
})
export class KeyedAgent {}

@WorkflowStart({
  name: "keyed-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
export class KeyedStart {}

@WorkflowFinish({
  name: "keyed-workflow-finish",
  description: "Done",
  output: WorkflowFinishTextDto,
})
export class KeyedFinish {}

@Workflow({
  name: "keyed-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(KeyedStart).toAgent(KeyedAgent).toFinish(KeyedFinish)],
  defaults: { models: { maxTokens: 1000, temperature: 0 } },
  piiPolicies: [EmployeeTokenPiiPolicy, OwnKeyPiiPolicy, AppKeyPiiPolicy],
  providers: [EmployeeDirectory],
})
export class KeyedWorkflow {}

/** The same workflow in an application that sets no key: its project detector needs one. */
@Application({
  name: "unkeyed-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [KeyedWorkflow],
  executionContext: KeyedExecutionContext,
  budgets: TEST_BUDGETS,
})
export class UnkeyedApplication {}

/** The keyed application's database storage (#1321): its PII key is `piiSecret`, the variable `PII_APP_KEY`. */
@DatabaseStorage({
  name: "keyed-storage",
  driver: SqliteDriver({ path: ":memory:" }),
  auditLogTtl: hours(1),
  ledgerEntriesTtl: hours(1),
  piiSecret: secret("PII_APP_KEY"),
})
export class KeyedStorage {}

/** The keyed application (#120): its PII key is the storage's `piiSecret`. */
@Application({
  name: "keyed-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: KeyedStorage,
  workflows: [KeyedWorkflow],
  executionContext: KeyedExecutionContext,
  budgets: TEST_BUDGETS,
})
export class KeyedApplication {}
