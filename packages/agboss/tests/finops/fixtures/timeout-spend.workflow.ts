/**
 * #899, #1872: judges and arbiters in code, each with a chat and with a decisions model, that ask `plan.asks`
 * questions one after the other and then never answer — so a test runs them past their timeout of 5 s with calls
 * that answered, or with one still under way.
 */
import { Application } from "../../../src/application/application.js";
import { PlainTextDto, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Agent,
  Arbiter,
  ArbiterChatModel,
  ArbiterDecisionModel,
  Arbitrate,
  Decision,
  inline,
  Judge,
  JudgeChatModel,
  JudgeDecisionModel,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type JudgeHandler,
  type JudgeVerdict,
} from "../../../src/index.js";
import {
  TestDecisionsModelProvider,
  TestModelProvider,
} from "../../../src/testing/test-model-provider.js";
import { days, seconds, Ttl } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { CandidateDto, ScoreDto } from "../../flow/fixtures/quorum-dtos.js";
import { SkillsPanelAgent } from "../../flow/fixtures/quorum-runtime-parts.js";
import { onStart, toAgent } from "../../helpers/flow.js";

/** How many questions the code asks before it hangs, and what is called as it asks and once it hangs. */
export const plan: { asks: number; asking: () => void; hung: () => void } = {
  asks: 1,
  asking: () => undefined,
  hung: () => undefined,
};

const QUESTION = {
  state: "an answer",
  questions: { fine: Decision.boolean("Is it fine?") },
} as const;

async function askThenHang(ask: () => Promise<unknown>): Promise<never> {
  for (let asked = 0; asked < plan.asks; asked += 1) {
    const answer = ask();
    plan.asking();
    await answer;
  }
  plan.hung();
  return new Promise<never>(() => undefined);
}

const CODE = { maxModelCalls: 4, timeout: seconds(5) } as const;
const CHAT = { model: "local/checker" } as const;
const DECISIONS = {
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
} as const;

@Judge({
  name: "late-chat-judge",
  ...CODE,
  ...CHAT,
  output: PlainTextDto,
  deps: [JudgeChatModel],
})
export class LateChatJudge implements JudgeHandler<PlainTextDto> {
  constructor(private readonly judgeModel: JudgeChatModel) {}
  judge(): Promise<JudgeVerdict> {
    return askThenHang(() => this.judgeModel.invoke("Is it fine?"));
  }
}

@Judge({
  name: "late-decision-judge",
  ...CODE,
  ...DECISIONS,
  output: PlainTextDto,
  deps: [JudgeDecisionModel],
})
export class LateDecisionJudge implements JudgeHandler<PlainTextDto> {
  constructor(private readonly judgeModel: JudgeDecisionModel) {}
  judge(): Promise<JudgeVerdict> {
    return askThenHang(() => this.judgeModel.decide(QUESTION));
  }
}

const AGENT = {
  description: "Writes an answer",
  prompt: inline("Write."),
  model: "local/writer",
} as const;

@Agent({ name: "chat-judged-agent", ...AGENT, judges: [LateChatJudge] })
export class ChatJudgedAgent {}

@Agent({ name: "decision-judged-agent", ...AGENT, judges: [LateDecisionJudge] })
export class DecisionJudgedAgent {}

@Arbiter({ name: "late-chat-arbiter", ...CODE, ...CHAT, deps: [ArbiterChatModel] })
export class LateChatArbiter {
  constructor(private readonly arbiterModel: ArbiterChatModel) {}
  @Arbitrate(SkillsPanelAgent)
  isCounted(_answer: ScoreDto): Promise<boolean> {
    return askThenHang(() => this.arbiterModel.invoke("Is it fine?"));
  }
}

@Arbiter({ name: "late-decision-arbiter", ...CODE, ...DECISIONS, deps: [ArbiterDecisionModel] })
export class LateDecisionArbiter {
  constructor(private readonly arbiterModel: ArbiterDecisionModel) {}
  @Arbitrate(SkillsPanelAgent)
  isCounted(_answer: ScoreDto): Promise<boolean> {
    return askThenHang(() => this.arbiterModel.decide(QUESTION));
  }
}

const ARBITRATED_START = { description: "A candidate", input: CandidateDto } as const;
const START = { description: "A question", input: WorkflowStartTextDto } as const;

@WorkflowStart({ name: "chat-judged-workflow-start", ...START })
export class ChatJudgedStart {}

@WorkflowStart({ name: "decision-judged-workflow-start", ...START })
export class DecisionJudgedStart {}

@WorkflowStart({ name: "chat-arbitrated-workflow-start", ...ARBITRATED_START })
export class ChatArbitratedStart {}

@WorkflowStart({ name: "decision-arbitrated-workflow-start", ...ARBITRATED_START })
export class DecisionArbitratedStart {}

@WorkflowFinish({
  name: "late-workflow-finish",
  description: "Never reached",
  output: WorkflowFinishTextDto,
})
class LateFinish {}

@WorkflowFinish({
  name: "late-arbitrated-workflow-finish",
  description: "Never reached",
  output: ScoreDto,
})
class LateArbitratedFinish {}

@Workflow({
  name: "timeout-spend-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: {
    actions: { timeout: seconds(30) },
    models: { maxTokens: 1000, temperature: 0 },
  },
  flow: [
    onStart(ChatJudgedStart)
      .toAgent(ChatJudgedAgent)
      .toFinish(LateFinish),
    onStart(DecisionJudgedStart)
      .toAgent(DecisionJudgedAgent)
      .toFinish(LateFinish),
    onStart(ChatArbitratedStart)
      .inParallel([toAgent(SkillsPanelAgent)])
      .arbitratedBy(LateChatArbiter)
      .joinQuorum({ min: 1 })
      .toFinish(LateArbitratedFinish),
    onStart(DecisionArbitratedStart)
      .inParallel([toAgent(SkillsPanelAgent)])
      .arbitratedBy(LateDecisionArbiter)
      .joinQuorum({ min: 1 })
      .toFinish(LateArbitratedFinish),
  ],
})
class TimeoutSpendWorkflow {}

@Application({
  name: "timeout-spend-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [TimeoutSpendWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(30) },
})
export class TimeoutSpendApplication {}
