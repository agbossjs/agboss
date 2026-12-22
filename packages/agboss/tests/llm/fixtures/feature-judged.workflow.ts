import { Agent, Decision, defineFeatures, Judge, Workflow, inline, Ttl } from "../../../src/index.js";
import {
  JudgeDecisionModel,
  JudgeVerdict,
  type JudgeHandler,
  type JudgeInput,
} from "../../../src/index.js";
import { PlainTextDto } from "../../../src/dto/index.js";
import { onStart } from "../../helpers/flow.js";
import { DEFAULTS, MODEL_PROVIDERS, Reply, TaskStart } from "../../judges/fixtures/judged.workflow.js";
import { LUNA } from "../../judges/fixtures/decision-judged.workflow.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { TestDecisionsModelProvider } from "../../../src/testing/test-model-provider.js";
import { LocalModelProvider } from "../../models/providers.fixture.js";
import { days } from "../../../src/units/index.js";

/** The catalog the judge asks (#1703): a yes/no, a choice and a score. */
export const TONE = defineFeatures({
  name: "tone",
  group: "tone",
  features: {
    angry: Decision.boolean("Is the writer angry?"),
    topic: Decision.choice("What is it about?", { billing: "money", tech: null }),
    urgency: Decision.score("How urgent?", ["none", "low", "high"]),
  },
});

/** Asks the whole set, then one of its features again: two decisions in one visit. */
@Judge({
  maxModelCalls: 4,
  name: "tone-judge",
  model: LUNA,
  modelProvider: TestDecisionsModelProvider,
  output: PlainTextDto,
  deps: [JudgeDecisionModel],
})
export class ToneJudge implements JudgeHandler<PlainTextDto> {
  constructor(private readonly judgeModel: JudgeDecisionModel) {}

  async judge({ output }: JudgeInput<PlainTextDto>): Promise<JudgeVerdict> {
    const all = await this.judgeModel.decide({ state: output.text, features: TONE });
    const again = await this.judgeModel.decide({
      state: output.text,
      features: TONE.pick({ ids: ["angry"] }),
    });
    return all.angry.probability < 0.5 && again.angry.probability < 0.5
      ? JudgeVerdict.passed({ metrics: { level: all.urgency.level } })
      : JudgeVerdict.failed("Be calm.");
  }
}

@Agent({
  name: "tone-writer-agent",
  prompt: inline("Write."),
  description: "Writes an answer",
  model: "local/llama",
  judges: [ToneJudge],
  executionLimits: { maxRetries: 0 },
})
export class ToneWriter {}

const flow = [
  onStart(TaskStart)
    .toAgent(ToneWriter)
    .toFinish(Reply),
];

/** The workflow that declares the set its judge asks. */
@Workflow({
  name: "declared-tone-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow,
  defaults: DEFAULTS,
  features: [TONE],
})
export class DeclaredDesk {}

@Application({
  name: "declared-tone-application",
  modelProvider: LocalModelProvider,
  version: "1.0.0",
  workflows: [DeclaredDesk],
  providers: MODEL_PROVIDERS,
  budgets: TEST_BUDGETS,
})
export class DeclaredDeskApplication {}

/** The same judge in a workflow that declares nothing. */
@Workflow({
  name: "undeclared-tone-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow,
  defaults: DEFAULTS,
})
export class UndeclaredDesk {}

@Application({
  name: "undeclared-tone-application",
  modelProvider: LocalModelProvider,
  version: "1.0.0",
  workflows: [UndeclaredDesk],
  providers: MODEL_PROVIDERS,
  budgets: TEST_BUDGETS,
})
export class UndeclaredDeskApplication {}
