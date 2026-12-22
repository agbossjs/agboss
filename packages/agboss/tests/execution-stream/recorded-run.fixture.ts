/** #1613: applications that record the execution stream (and one that does not), with an agent whose text is masked for observers. */
import {
  Agent,
  PiiKind,
  PiiPolicy,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import { StreamRetention } from "../../src/application/retention.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { minutes } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { DEFAULTS, MODEL_PROVIDERS } from "../judges/fixtures/judged.workflow.js";
import { LocalModelProvider } from "../models/providers.fixture.js";

@PiiPolicy({
  name: "stream-contact-pii-policy",
  description: "Masks emails and cards",
  rules: [PiiKind.Email.mask(), PiiKind.CardNumber.mask()],
})
export class StreamContactPolicy {}

@Agent({
  name: "recorded-agent",
  prompt: inline("Write."),
  description: "Writes",
  model: "local/llama",
})
export class RecordedAgent {}

@WorkflowStart({
  name: "recorded-workflow-start",
  description: "A task",
  input: WorkflowStartTextDto,
})
export class RecordedStart {}

@WorkflowFinish({
  name: "recorded-workflow-finish",
  description: "Reply",
  output: WorkflowFinishTextDto,
})
class RecordedFinish {}

@Workflow({
  name: "recorded-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  flow: [onStart(RecordedStart).toAgent(RecordedAgent).toFinish(RecordedFinish)],
  defaults: DEFAULTS,
})
class RecordedWorkflow {}

/** Records, keeps an ended tree's stream for ten minutes. */
@Application({
  name: "recorded-application",
  modelProvider: LocalModelProvider,
  version: "1.0.0",
  workflows: [RecordedWorkflow],
  providers: MODEL_PROVIDERS,
  piiPolicies: [StreamContactPolicy],
  retention: { executionStream: minutes(10), runTtl: minutes(10) },
  budgets: TEST_BUDGETS,
})
export class RecordedApplication {}

/** Records, and removes the stream when the tree ends. */
@Application({
  name: "recorded-short-application",
  modelProvider: LocalModelProvider,
  version: "1.0.0",
  workflows: [RecordedWorkflow],
  providers: MODEL_PROVIDERS,
  retention: { executionStream: StreamRetention.WhenTreeEnds, runTtl: minutes(10) },
  budgets: TEST_BUDGETS,
})
export class RecordedShortApplication {}

/** The same application with no opt-in: nothing is recorded. */
@Application({
  name: "unrecorded-application",
  modelProvider: LocalModelProvider,
  version: "1.0.0",
  workflows: [RecordedWorkflow],
  providers: MODEL_PROVIDERS,
  piiPolicies: [StreamContactPolicy],
  retention: { runTtl: minutes(10) },
  budgets: TEST_BUDGETS,
})
export class UnrecordedApplication {}
