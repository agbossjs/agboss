/**
 * A text agent with a model judge and the contact PII policy: the application of the streaming
 * tests (#1004, #1006, #1007). The judge asks its own model, so it is an internal model call whose
 * text must never reach the user's stream.
 */
import {
  Agent,
  Judge,
  JudgeChatModel,
  JudgeVerdict,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type JudgeHandler,
  type JudgeInput,
  inline,
  Ttl,
} from "../../src/index.js";
import { Application } from "../../src/application/application.js";
import { PlainTextDto, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { StreamEventKind, type ExecutionStreamEvent } from "../../src/run/types.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart } from "../helpers/flow.js";
import { DEFAULTS, MODEL_PROVIDERS } from "../judges/fixtures/judged.workflow.js";
import { ContactPiiPolicy } from "../pii/pii.fixture.js";
import { LocalModelProvider } from "../models/providers.fixture.js";
import { days } from "../../src/units/index.js";

/** What the judge's model is asked: it answers `PASS…` or `FAIL…`. */
@Judge({
  maxModelCalls: 4,
  name: "audit-judge",
  model: "local/judge",
  output: PlainTextDto,
  deps: [JudgeChatModel],
})
export class AuditJudge implements JudgeHandler<PlainTextDto> {
  constructor(private readonly judgeModel: JudgeChatModel) {}

  async judge({ output }: JudgeInput<PlainTextDto>): Promise<JudgeVerdict> {
    const said = await this.judgeModel.invoke(`INTERNAL RUBRIC. Is this fine? ${output.text}`);
    return said.startsWith("PASS") ? JudgeVerdict.passed() : JudgeVerdict.failed("not fine");
  }
}

@Agent({
  name: "audit-writer-agent",
  prompt: inline("Write."),
  description: "Writes an answer",
  model: "local/llama",
  judges: [AuditJudge],
  executionLimits: { maxRetries: 1 },
  piiPolicies: [ContactPiiPolicy],
})
export class AuditWriter {}

@WorkflowStart({ name: "audit-workflow-start", description: "A task", input: WorkflowStartTextDto })
export class AuditStart {}

@WorkflowFinish({
  name: "audit-workflow-finish",
  description: "The reply",
  output: WorkflowFinishTextDto,
})
export class AuditFinish {}

@Workflow({
  name: "audit-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(AuditStart).toAgent(AuditWriter).toFinish(AuditFinish)],
  defaults: DEFAULTS,
})
export class AuditWorkflow {}

@Application({
  name: "audit-judge-application",
  modelProvider: LocalModelProvider,
  version: "1.0.0",
  workflows: [AuditWorkflow],
  providers: MODEL_PROVIDERS,
  budgets: TEST_BUDGETS,
})
export class AuditJudgeApplication {}

/** The text of every `textDelta`, in order. */
export const deltas = (events: readonly ExecutionStreamEvent[]): string[] =>
  events.flatMap((event) => (event.kind === StreamEventKind.TextDelta ? [event.delta] : []));
