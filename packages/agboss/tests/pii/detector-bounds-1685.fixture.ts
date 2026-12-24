/** #1685: an application whose project detector never answers, with an agent that reads through it and one that excludes it. */
import {
  Agent,
  Observer,
  PiiAction,
  PiiPolicy,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
  type PiiMatch,
  type PiiPolicyHandler,
} from "../../src/index.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import type {
  AgentEndEvent,
  AgentStartEvent,
  ExecutionErrorEvent,
} from "../../src/core/observability.js";
import { Application } from "../../src/application/application.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { RecordingLogger } from "../helpers/log.js";

/** What the detector was asked, and whether it answers (never, unless a test says so). */
export const stuckDetector = {
  asked: [] as string[],
  reset(): void {
    this.asked.length = 0;
  },
};

@PiiPolicy({ name: "stuck-pii-policy", action: PiiAction.mask(), timeout: seconds(3) })
export class StuckPiiPolicy implements PiiPolicyHandler {
  findMatches(text: string): Promise<readonly PiiMatch[]> {
    stuckDetector.asked.push(text);
    return new Promise<readonly PiiMatch[]>(() => undefined);
  }
}

/** What the observers were handed. */
export const observed = {
  starts: [] as AgentStartEvent[],
  ends: [] as AgentEndEvent[],
  errors: [] as ExecutionErrorEvent[],
  reset(): void {
    this.starts.length = 0;
    this.ends.length = 0;
    this.errors.length = 0;
  },
};

@Observer()
export class BoundsObserver {
  onAgentStart(event: AgentStartEvent): void {
    observed.starts.push(event);
  }
  onAgentEnd(event: AgentEndEvent): void {
    observed.ends.push(event);
  }
  onExecutionError(event: ExecutionErrorEvent): void {
    observed.errors.push(event);
  }
}

@Agent({
  name: "reading-agent",
  description: "Reads through the stuck detector",
  prompt: inline("Answer."),
  model: "test/reading",
})
export class ReadingAgent {}

@Agent({
  name: "excluding-agent",
  description: "Its model never reads through the stuck detector",
  prompt: inline("Answer."),
  model: "test/excluding",
  excludePiiPolicies: [StuckPiiPolicy],
})
export class ExcludingAgent {}

@WorkflowStart({
  name: "reading-start-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
export class ReadingStart {}
@WorkflowFinish({
  name: "reading-finish-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class ReadingFinish {}
@WorkflowStart({
  name: "excluding-start-workflow-start",
  description: "A message",
  input: WorkflowStartTextDto,
})
export class ExcludingStart {}
@WorkflowFinish({
  name: "excluding-finish-workflow-finish",
  description: "The answer",
  output: WorkflowFinishTextDto,
})
export class ExcludingFinish {}

const defaults = {
  actions: { timeout: seconds(30) },
  models: { maxTokens: 1000, temperature: 0 },
  tools: { maxToolCalls: 3 },
} as const;

@Workflow({
  name: "reading-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ReadingStart).toAgent(ReadingAgent).toFinish(ReadingFinish)],
  defaults,
})
export class ReadingWorkflow {}

@Workflow({
  name: "excluding-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ExcludingStart).toAgent(ExcludingAgent).toFinish(ExcludingFinish)],
  defaults,
})
export class ExcludingWorkflow {}

@Application({
  name: "stuck-detector-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [ReadingWorkflow, ExcludingWorkflow],
  piiPolicies: [StuckPiiPolicy],
  observers: [BoundsObserver],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
})
export class StuckDetectorApplication {}
