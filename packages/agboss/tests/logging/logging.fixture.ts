/**
 * The logging test application (#1610): a workflow whose one action runs a script a test sets, with
 * `StepLogger` and the `Logger` injected, and the same workflow as the child of another — so a test
 * logs inside a root and inside a child with its own policies.
 */
import {
  Action,
  ExecutionContext,
  Injectable,
  Logger,
  PiiAction,
  PiiKind,
  PiiPolicy,
  StepLogger,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type PiiMatch,
  type PiiPolicyHandler,
} from "../../src/index.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { Application } from "../../src/application/application.js";
import type { Class } from "../../src/components/injection.js";
import { hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart, toWorkflow } from "../helpers/flow.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";

import { days } from "../../src/units/index.js";
/** The application's masking of an email address (a format). */
@PiiPolicy({
  name: "log-email-pii-policy",
  description: "Hides email addresses",
  rules: [PiiKind.Email.mask()],
})
export class LogEmailPolicy {}

/** The child workflow's own policy: a project's detector that answers later than it is asked. */
@PiiPolicy({
  name: "secret-code-pii-policy",
  description: "Hides secret codes, asking a directory first",
  action: PiiAction.mask(),
})
export class SecretCodePolicy implements PiiPolicyHandler {
  async findMatches(text: string): Promise<readonly PiiMatch[]> {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    return [...text.matchAll(/SECRET-\d+/g)].map((hit) => ({
      start: hit.index,
      end: hit.index + hit[0].length,
    }));
  }
}

/** The text a failing detector fails on: the run itself carries none, so only the log call under test fails. */
export const BOOM = "[boom]";

/** A policy whose detector answers with a rejection. */
@PiiPolicy({
  name: "rejecting-pii-policy",
  description: "Rejects",
  action: PiiAction.mask(),
})
export class RejectingPolicy implements PiiPolicyHandler {
  findMatches(text: string): Promise<readonly PiiMatch[]> {
    return text.includes(BOOM) ? Promise.reject(new Error("directory down")) : Promise.resolve([]);
  }
}

/** A policy whose detector never answers: an entry that needs it waits for the bound. */
@PiiPolicy({
  name: "stuck-pii-policy",
  description: "Never answers",
  action: PiiAction.mask(),
  // a day: only the stop's end can end the wait
  timeout: hours(24),
})
export class StuckPolicy implements PiiPolicyHandler {
  findMatches(): Promise<readonly PiiMatch[]> {
    return new Promise<readonly PiiMatch[]>(() => undefined);
  }
}

/** The execution's own fields, one of them sensitive: masked wherever it appears in a log. */
export class LogExecutionContext extends ExecutionContext {
  @Text({ optional: true, sensitive: PiiAction.mask() })
  author?: string;
}

/** A policy whose detector throws. */
@PiiPolicy({
  name: "broken-pii-policy",
  description: "Throws",
  action: PiiAction.mask(),
})
export class BrokenPolicy implements PiiPolicyHandler {
  findMatches(text: string): readonly PiiMatch[] {
    if (text.includes(BOOM)) throw new Error("detector down");
    return [];
  }
}

/** What the next run of `LoggingAction` does: a test sets it. */
export const script: {
  run: (log: StepLogger, logger: Logger) => Promise<void> | void;
} = { run: () => undefined };

@Injectable()
export class Marker {}

@Action({
  timeout: seconds(30),
  name: "logging-action",
  description: "Runs the script of the test",
  effect: "read-only",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
  deps: [StepLogger, Logger],
})
export class LoggingAction {
  constructor(
    private readonly log: StepLogger,
    private readonly logger: Logger,
  ) {}

  async execute(): Promise<WorkflowFinishTextDto> {
    await script.run(this.log, this.logger);
    return { text: "logged" };
  }
}

@WorkflowStart({
  name: "logging-workflow-start",
  description: "A text",
  input: WorkflowStartTextDto,
})
export class LoggingStart {}

@WorkflowFinish({
  name: "logging-workflow-finish",
  description: "The text",
  output: WorkflowFinishTextDto,
})
export class LoggingFinish {}

const defaults = { actions: { timeout: seconds(30) } } as const;

/** The workflow of the action, with its own policies where asked: a root, and the child of another. */
export function loggingWorkflow(piiPolicies: readonly Class[] = []): Class {
  @Workflow({
    name: "logging-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(LoggingStart).toAction(LoggingAction).toFinish(LoggingFinish)],
    defaults,
    ...(piiPolicies.length === 0 ? {} : { piiPolicies: [...piiPolicies] }),
  })
  class LoggingWorkflow {}
  return LoggingWorkflow;
}

@WorkflowStart({
  name: "parent-workflow-start",
  description: "A text",
  input: WorkflowStartTextDto,
})
export class ParentStart {}

@WorkflowFinish({
  name: "parent-workflow-finish",
  description: "The text",
  output: WorkflowFinishTextDto,
})
export class ParentFinish {}

/** A parent that launches the logging workflow as its child. */
export function parentWorkflow(child: Class): Class {
  @Workflow({
    name: "parent-workflow",
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [onStart(ParentStart).toWorkflow(child).toFinish(ParentFinish)],
    defaults,
  })
  class ParentWorkflow {}
  return ParentWorkflow;
}

/** What an application is made of in a test of the log. */
export interface LoggingApplicationOptions {
  readonly providers?: readonly Class[];
  readonly piiPolicies?: readonly Class[];
  readonly observers?: readonly Class[];
  /** The child workflow's own policies; with it the application runs a parent, and `ParentStart` opens it. */
  readonly childPolicies?: readonly Class[];
  readonly asChild?: boolean;
  /** The application's execution context class (a field marked `sensitive`). */
  readonly executionContext?: Class;
}

/** The application of a test of the log; its start is `LoggingStart`, or `ParentStart` as a child. */
export function loggingApplication(options: LoggingApplicationOptions = {}): Class {
  const root = loggingWorkflow(options.childPolicies);
  const workflows = options.asChild === true ? [parentWorkflow(root)] : [root];
  @Application({
    name: "logging-application",
    modelProvider: TestModelProvider,
    version: "1.0.0",
    workflows,
    budgets: TEST_BUDGETS,
    ...(options.providers === undefined ? {} : { providers: [...options.providers] }),
    ...(options.observers === undefined ? {} : { observers: [...options.observers] as never }),
    ...(options.piiPolicies === undefined
      ? {}
      : { piiPolicies: [...options.piiPolicies] as never }),
    ...(options.executionContext === undefined
      ? {}
      : { executionContext: options.executionContext as never }),
  })
  class LoggingApplication {}
  return LoggingApplication;
}

export { toWorkflow };
