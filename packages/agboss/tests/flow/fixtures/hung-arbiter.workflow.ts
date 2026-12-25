/**
 * #1877: quorums with a check that never answers: an arbiter on one candidate, alone or beside two more, and a judge of
 * one candidate's agent; and an arbiter of a reservation that can be undone. Each check asks its model first, so it has paid by the time it runs past its timeout of 5 s.
 */
import { Application } from "../../../src/application/application.js";
import {
  Agent,
  Arbiter,
  ArbiterDecisionModel,
  Arbitrate,
  Decision,
  inline,
  Judge,
  JudgeDecisionModel,
  listOf,
  StepError,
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
import { sqliteTestStorage } from "../../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { onStart, toAction, toAgent, toFinish } from "../../helpers/flow.js";
import { TEST_BUDGETS } from "./budgets.js";
import { CandidateDto, ScoreDto } from "./quorum-dtos.js";
import { HirePanelAgent, RisksPanelAgent, SkillsPanelAgent } from "./quorum-runtime-parts.js";
import {
  BookRoomAction,
  BookSeatAction,
  ReviewReservationsAction,
  TripBookingDesk,
  TripRequestDto,
  TripReviewedWorkflowFinish,
  TripRoomDto,
  TripSeatDto,
} from "./quorum-undo.fixture.js";

/** Called once a check hangs. */
export const check: { hung: () => void } = { hung: () => undefined };

const QUESTION = {
  state: "an answer",
  questions: { fine: Decision.boolean("Is it fine?") },
} as const;

async function askThenHang(ask: () => Promise<unknown>): Promise<never> {
  await ask();
  check.hung();
  return new Promise<never>(() => undefined);
}

const HANGS = {
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  maxModelCalls: 4,
  timeout: seconds(5),
} as const;

/** Never says whether the skills count; counts every other answer. */
@Arbiter({ name: "hung-arbiter", ...HANGS, deps: [ArbiterDecisionModel] })
export class HungArbiter {
  constructor(private readonly arbiterModel: ArbiterDecisionModel) {}

  @Arbitrate(SkillsPanelAgent)
  fromSkills(_answer: ScoreDto): Promise<boolean> {
    return askThenHang(() => this.arbiterModel.decide(QUESTION));
  }

  @Arbitrate(RisksPanelAgent, HirePanelAgent)
  fromOthers(_answer: ScoreDto): boolean {
    return true;
  }
}

@Arbiter({ name: "hung-only-arbiter", ...HANGS, deps: [ArbiterDecisionModel] })
export class HungOnlyArbiter {
  constructor(private readonly arbiterModel: ArbiterDecisionModel) {}

  @Arbitrate(SkillsPanelAgent)
  fromSkills(_answer: ScoreDto): Promise<boolean> {
    return askThenHang(() => this.arbiterModel.decide(QUESTION));
  }
}

/** Never says whether the seat counts; counts the room. */
@Arbiter({ name: "hung-seat-arbiter", ...HANGS, deps: [ArbiterDecisionModel] })
export class HungSeatArbiter {
  constructor(private readonly arbiterModel: ArbiterDecisionModel) {}

  @Arbitrate(BookSeatAction)
  isSeat(_answer: TripSeatDto): Promise<boolean> {
    return askThenHang(() => this.arbiterModel.decide(QUESTION));
  }

  @Arbitrate(BookRoomAction)
  isRoom(_answer: TripRoomDto): boolean {
    return true;
  }
}

@Judge({ name: "hung-judge", ...HANGS, output: ScoreDto, deps: [JudgeDecisionModel] })
export class HungJudge implements JudgeHandler<ScoreDto> {
  constructor(private readonly judgeModel: JudgeDecisionModel) {}

  judge(): Promise<JudgeVerdict> {
    return askThenHang(() => this.judgeModel.decide(QUESTION));
  }
}

@Agent({
  name: "judged-skills-agent",
  description: "Scores the skills",
  prompt: inline("Score the skills."),
  model: "local/writer",
  input: { candidate: CandidateDto },
  output: ScoreDto,
  judges: [HungJudge],
})
export class JudgedSkillsAgent {}

const START = { description: "A candidate", input: CandidateDto } as const;

@WorkflowStart({ name: "one-branch-workflow-start", ...START })
export class OneBranchStart {}

@WorkflowStart({ name: "handled-branch-workflow-start", ...START })
export class HandledBranchStart {}

@WorkflowStart({ name: "three-branches-workflow-start", ...START })
export class ThreeBranchesStart {}

@WorkflowStart({ name: "judged-branch-workflow-start", ...START })
export class JudgedBranchStart {}

@WorkflowFinish({
  name: "scored-workflow-finish",
  description: "The counted scores",
  output: listOf(ScoreDto),
})
export class ScoredFinish {}

@WorkflowFinish({
  name: "scored-one-workflow-finish",
  description: "The only counted score",
  output: ScoreDto,
})
export class ScoredOneFinish {}

@WorkflowFinish({
  name: "unjudged-workflow-finish",
  description: "An answer could not be judged",
  output: CandidateDto,
})
export class UnjudgedFinish {}

const WORKFLOW = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: {
    actions: { timeout: seconds(30) },
    models: { maxTokens: 1000, temperature: 0 },
  },
} as const;

/** One candidate, so one score. */
@Workflow({
  name: "one-candidate-workflow",
  ...WORKFLOW,
  flow: [
    onStart(OneBranchStart)
      .inParallel([toAgent(SkillsPanelAgent)])
      .arbitratedBy(HungOnlyArbiter)
      .joinQuorum({ min: 1 })
      .toFinish(ScoredOneFinish),
    onStart(HandledBranchStart)
      .inParallel([toAgent(SkillsPanelAgent)])
      .arbitratedBy(HungOnlyArbiter)
      .joinQuorum({ min: 1 })
      .onError(StepError.CodeTimeout, toFinish(UnjudgedFinish))
      .toFinish(ScoredOneFinish),
  ],
})
class OneCandidateWorkflow {}

/** Three candidates, of which two are enough. */
@Workflow({
  name: "three-candidates-workflow",
  ...WORKFLOW,
  flow: [
    onStart(ThreeBranchesStart)
      .inParallel([toAgent(SkillsPanelAgent), toAgent(RisksPanelAgent), toAgent(HirePanelAgent)])
      .arbitratedBy(HungArbiter)
      .joinQuorum({ min: 2 })
      .toFinish(ScoredFinish),
    onStart(JudgedBranchStart)
      .inParallel([toAgent(JudgedSkillsAgent), toAgent(RisksPanelAgent), toAgent(HirePanelAgent)])
      .joinQuorum({ min: 2 })
      .toFinish(ScoredFinish),
  ],
})
class ThreeCandidatesWorkflow {}

@WorkflowStart({
  name: "reserved-trip-workflow-start",
  description: "A reservation",
  input: TripRequestDto,
})
export class ReservedTripStart {}

/** Two reservations that can be undone, of which one is enough. */
@Workflow({
  name: "reserved-trip-workflow",
  ...WORKFLOW,
  flow: [
    onStart(ReservedTripStart)
      .inParallel([toAction(BookSeatAction), toAction(BookRoomAction)])
      .arbitratedBy(HungSeatArbiter)
      .joinQuorum({ min: 1, max: 2 })
      .toAction(ReviewReservationsAction)
      .toFinish(TripReviewedWorkflowFinish),
  ],
  providers: [TripBookingDesk],
})
class ReservedTripWorkflow {}

const APPLICATION = {
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [OneCandidateWorkflow, ThreeCandidatesWorkflow, ReservedTripWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(30) },
} as const;

@Application({ name: "hung-arbiter-application", ...APPLICATION })
export class HungArbiterApplication {}

@Application({
  name: "hung-arbiter-sqlite-application",
  ...APPLICATION,
  storage: sqliteTestStorage(),
})
export class HungArbiterSqliteApplication {}
