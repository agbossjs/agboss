import { hours, Ttl, days } from "../../../src/units/index.js";
import { Text, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Agent,
  ExecutionContext,
  Observer,
  PiiKind,
  PiiPolicy,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  type ExecutionSteeredEvent,
} from "../../../src/index.js";
import { onStart } from "../../helpers/flow.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";

/**
 * #1529: a research agent that waits at a gate a test opens, then a summary agent — the two agents an
 * operator's directive may name — and an observer of the directives' outcomes.
 */

export const steerSeen: {
  /** Resolves with the thread when the gate step began. */
  started?: (thread: string) => void;
  /** Opens the gate. */
  open?: () => void;
  events: ExecutionSteeredEvent[];
} = { events: [] };

export class NoteDto {
  @Text({ prompt: "what was found" })
  text!: string;
}

/** Waits at a gate a test opens, or until its execution's abort. */
@Tool({
  name: "steer-gate-tool",
  description: "Waits at a gate",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: NoteDto,
  output: NoteDto,
  deps: [ExecutionContext],
})
export class SteerGate {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(input: NoteDto): Promise<NoteDto> {
    const { signal, threadId } = this.executionContext;
    steerSeen.started?.(threadId);
    return new Promise((resolve) => {
      steerSeen.open = () => {
        resolve(input);
      };
      signal.addEventListener("abort", () => {
        resolve(input);
      });
    });
  }
}

/** Hides email addresses from what is kept: an instruction's masked text. */
@PiiPolicy({
  name: "steer-email-pii-policy",
  description: "Masks email addresses",
  rules: [PiiKind.Email.mask()],
})
export class SteerEmailPiiPolicy {}

@Observer({ name: "steer-observer" })
export class SteerObserver {
  onExecutionSteered(event: ExecutionSteeredEvent): void {
    steerSeen.events.push(event);
  }
}

@Agent({
  name: "research-agent",
  description: "Researches through the gate",
  prompt: inline("Research the request."),
  tools: [SteerGate],
  model: "test/research",
  input: { message: WorkflowStartTextDto },
  output: NoteDto,
})
export class ResearchAgent {}

@Agent({
  name: "summary-agent",
  description: "Summarises the research",
  prompt: inline("Summarise the research."),
  model: "test/summary",
  input: { note: NoteDto },
  output: NoteDto,
})
export class SummaryAgent {}

@WorkflowStart({
  name: "steer-workflow-start",
  description: "A request",
  input: WorkflowStartTextDto,
})
export class SteerStart {}

@WorkflowFinish({ name: "steer-workflow-finish", description: "The summary", output: NoteDto })
export class SteerFinish {}

@Workflow({
  name: "steer-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 100, temperature: 0 }, tools: { maxToolCalls: 3 } },
  piiPolicies: [SteerEmailPiiPolicy],
  flow: [onStart(SteerStart)
    .toAgent(ResearchAgent)
    .toAgent(SummaryAgent)
    .toFinish(SteerFinish)],
})
export class SteerWorkflow {}

/** In memory, keeping its executions' history. */
@Application({
  name: "steer-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SteerWorkflow],
  observers: [SteerObserver],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class SteerApplication {}

/** On SQLite with a PII key: the directive is sealed on the fence row (#1401). */
@Application({
  name: "sqlite-steer-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  storage: sqliteTestStorage({ keyed: false, pii: { secret: "STEER_TEST_PII_SECRET" } }),
  workflows: [SteerWorkflow],
  observers: [SteerObserver],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class SqliteSteerApplication {}

@WorkflowStart({
  name: "steer-parent-workflow-start",
  description: "A request for the child",
  input: WorkflowStartTextDto,
})
export class SteerParentStart {}

@WorkflowFinish({
  name: "steer-parent-workflow-finish",
  description: "The child's summary",
  output: NoteDto,
})
export class SteerParentFinish {}

/** The steer workflow as a child: its agents read their root's directive. */
@Workflow({
  name: "steer-parent-workflow",
  version: "1.0.0",
  runTtl: days(7), historyTtl: Ttl.Forever,
  flow: [onStart(SteerParentStart)
    .toWorkflow(SteerWorkflow)
    .toFinish(SteerParentFinish)],
})
export class SteerParentWorkflow {}

@Application({
  name: "steer-parent-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SteerParentWorkflow],
  observers: [SteerObserver],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class SteerParentApplication {}
