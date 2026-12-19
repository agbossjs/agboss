import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Agent,
  ExecutionContext,
  ResumeDecision,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowSettings,
  WorkflowStart,
  inline,
  Ttl,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import {
  SharedCheckpointSaver,
  SharedExecutionRecordRepository,
  SharedPausedExecutionRepository,
} from "../../helpers/shared-infrastructure.js";
import { asked, MailLog, SendEmail } from "./mail.workflow.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { seconds, hours, days } from "../../../src/units/index.js";

/**
 * #336 AC2 — a rolling deploy of a child workflow: the parent `mail-parent-workflow` stays 1.0.0,
 * its child `mail-child-workflow` goes 1.0.0 → 2.0.0 with another prompt for its agent. A run
 * paused (or interrupted) inside the child on the first deployment is then incompatible with the
 * second: the root's `configHash` covers its children.
 */

/** The holds the hold tool started (the tests reset it): only the first one waits. */
export const holds: AbortSignal[] = [];

export class HoldQuery {
  @Text({ prompt: "what to wait for" })
  text!: string;
}

/** The first call waits until its execution is stopped; later ones return at once. */
@Tool({
  name: "mail-hold-tool",
  description: "Waits",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: HoldQuery,
  output: HoldQuery,
  deps: [ExecutionContext],
})
export class MailHold {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(input: HoldQuery): Promise<HoldQuery> {
    const { signal } = this.executionContext;
    holds.push(signal);
    if (holds.length > 1) return Promise.resolve(input);
    return new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        resolve(input);
      });
    });
  }
}

@Agent({
  name: "mailer-agent",
  description: "Sends the emails it is asked to",
  prompt: inline("Send the email you are asked to send."),
  tools: [MailHold, SendEmail],
  model: "test/mailer",
})
export class ChildMailerV1 {}

/** The second deployment's agent: the same name, another prompt. */
@Agent({
  name: "mailer-agent",
  description: "Sends the emails it is asked to",
  prompt: inline("Send the email you are asked to send, and sign it."),
  tools: [MailHold, SendEmail],
  model: "test/mailer",
})
export class ChildMailerV2 {}

@WorkflowStart({
  name: "mail-child-workflow-start",
  description: "The email to send",
  input: WorkflowStartTextDto,
})
export class MailChildStart {}

@WorkflowFinish({
  name: "mail-child-workflow-finish",
  description: "What was sent",
  output: WorkflowFinishTextDto,
})
export class MailChildFinish {}

@WorkflowStart({
  name: "mail-parent-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
export class MailParentStart {}

@WorkflowFinish({
  name: "mail-parent-workflow-finish",
  description: "The reply",
  output: WorkflowFinishTextDto,
})
export class MailParentFinish {}

const child = {
  name: "mail-child-workflow",
  defaults: {
    models: { maxTokens: 1000 },
    actions: { timeout: hours(1) },
    tools: { maxToolCalls: 3 },
  },
};

@Workflow({
  ...child,
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(MailChildStart)
    .toAgent(ChildMailerV1)
    .toFinish(MailChildFinish)],
})
export class MailChildV1 {}

@Workflow({
  ...child,
  modelProvider: TestModelProvider,
  version: "2.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(MailChildStart)
    .toAgent(ChildMailerV2)
    .toFinish(MailChildFinish)],
})
export class MailChildV2 {}

/** The parent of the first deployment. */
@Workflow({
  name: "mail-parent-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(MailParentStart)
    .toWorkflow(MailChildV1)
    .toFinish(MailParentFinish)],
})
export class MailParentV1 {}

/** The same parent on the second deployment: only its child changed. */
@Workflow({
  name: "mail-parent-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(MailParentStart)
    .toWorkflow(MailChildV2)
    .toFinish(MailParentFinish)],
})
export class MailParentV2 {}

/** The second deployment's parent, declaring that runs paused under the old child may continue. */
@Workflow({
  name: "mail-parent-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(MailParentStart)
    .toWorkflow(MailChildV2)
    .toFinish(MailParentFinish)],
})
export class MailParentV2Migrating {
  settings(): WorkflowSettings {
    return WorkflowSettings.builder()
      .onIncompatibleResume((resume) => {
        asked.push(resume);
        return ResumeDecision.Resume;
      })
      .build();
  }
}

/** What every deployment runs on: a durable database shared by the app instances of a test. */
const durable = [
  SharedCheckpointSaver,
  SharedPausedExecutionRepository,
  SharedExecutionRecordRepository,
  RecordingLogger,
];

const deployment = {
  providers: durable,
  budgets: TEST_BUDGETS,
  observers: [MailLog],
};

@Application({
  ...deployment,
  name: "mail-parent-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [MailParentV1],
})
export class MailParentV1Application {}

@Application({
  ...deployment,
  name: "mail-parent-application",
  modelProvider: TestModelProvider,
  version: "2.0.0",
  workflows: [MailParentV2],
})
export class MailParentV2Application {}

@Application({
  ...deployment,
  name: "mail-parent-application",
  modelProvider: TestModelProvider,
  version: "2.0.0",
  workflows: [MailParentV2Migrating],
})
export class MailParentV2MigratingApplication {}
