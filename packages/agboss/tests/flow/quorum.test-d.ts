import { StepError } from "../../src/core/error-families/step-errors.js";
import { describe, expectTypeOf, it } from "vitest";
import * as builder from "../../src/flow/builder.js";
import { onStart, toAction, toAgent, toFinish } from "../../src/flow/builder.js";
import type { FlowPath } from "../../src/flow/ast.js";
import { ExecutionContext } from "../../src/flow/context/execution-context.js";
import {
  Arbiter,
  ArbiterChatModel,
  ArbiterDecisionModel,
  Arbitrate,
  type ArbitratedAnswerOf,
  type ArbiterAnswerOf,
} from "../../src/flow/decorators/arbiter.js";
import type { WorkflowFinishTextDto } from "../../src/dto/index.js";
import {
  CommitteeChildWorkflow,
  CommitteeNoteAgent,
  FinanceDirectorExternalTask,
  LegalSignOffExternalTask,
  type SignOffDto,
} from "./fixtures/committee.fixture.js";
import * as index from "../../src/index.js";
import { Metadata, type Tracked } from "../../src/flow/metadata.js";
import { listOf, optional } from "../../src/flow/dto-wrappers.js";
import { seconds, workDays } from "../../src/units/index.js";
import {
  AuditorAgent,
  CultureScoreAgent,
  DealCriticAgent,
  DealWorkflowStart,
  FastScreenAgent,
  FitReviewWorkflowStart,
  FitSummaryAgent,
  FullReviewAgent,
  LegalAgent,
  OpenDealRoomAction,
  QuickRejectWorkflowFinish,
  SalaryFitAgent,
  ScoreAAgent,
  ScoreBAgent,
  ScoreCAgent,
  ScoreReviewFailedWorkflowFinish,
  ScoreSummaryAgent,
  SkillsScoreAgent,
  CandidateReviewWorkflowStart,
  DealRoomOpenedWorkflowFinish,
} from "./fixtures/quorum-agents.js";
import { CandidateDto, DealCritiqueDto, ScoreDto, SkillsScoreDto } from "./fixtures/quorum-dtos.js";
import { GoodScoreArbiter, ValidScoreArbiter } from "./fixtures/quorum.fixture.js";

/** #279 — quorums at compile time: what may follow a launch, arbiters, groups. */

const scores = () =>
  onStart(CandidateReviewWorkflowStart).inParallel([
    toAgent(ScoreAAgent),
    toAgent(ScoreBAgent),
    toAgent(ScoreCAgent),
  ]);
const fit = () =>
  onStart(FitReviewWorkflowStart).inParallel([
    toAgent(SkillsScoreAgent),
    toAgent(CultureScoreAgent),
    toAgent(SalaryFitAgent),
  ]);
const deal = () =>
  onStart(DealWorkflowStart).inParallel(
    [
      toAgent(LegalAgent),
      toAgent(DealCriticAgent),
      toAgent(DealCriticAgent),
      toAgent(AuditorAgent),
      toAgent(FastScreenAgent),
    ],
    { maxConcurrency: 4 },
  );

class OfficeCalendar {
  readonly name = "office";
}

describe("#279 AC11 / AC12: arbiters and quorum joins after a launch", () => {
  it("options are always an object; .arbitratedBy(…).join() does not compile", () => {
    // @ts-expect-error — the number shorthand is gone: .joinQuorum({ min: 2 })
    scores().joinQuorum(2);
    // @ts-expect-error — after .arbitratedBy(…) a quorum join, never .join()
    scores().arbitratedBy(ValidScoreArbiter).join();
    // @ts-expect-error — a deadline has a unit: seconds(30), not 30
    scores().joinQuorum({ min: 2, deadline: 30 });
    scores()
      .arbitratedBy(GoodScoreArbiter)
      .joinQuorum({ min: 2, max: 3, deadline: seconds(30) });
    // @ts-expect-error — working time needs the calendar that counts it (#1306)
    scores().joinQuorum({ min: 2, deadline: workDays(5) });
    // @ts-expect-error — a calendar beside a plain duration counts nothing (#1306)
    scores().joinQuorum({ min: 2, deadline: seconds(30), calendar: OfficeCalendar });
    scores().joinQuorum({ min: 2, deadline: workDays(5), calendar: OfficeCalendar });
    // @ts-expect-error — one arbiter per launch: .arbitratedBy(A).arbitratedBy(B) does not compile (no anyOf, no and / or)
    scores().arbitratedBy(GoodScoreArbiter).arbitratedBy(ValidScoreArbiter);
    // @ts-expect-error — anyOf(…) is gone with .acceptedBy(…)
    const gone: unknown = index.anyOf;
    expectTypeOf(gone).toBeUnknown();
    expectTypeOf(scores().arbitratedBy(ValidScoreArbiter)).toHaveProperty("joinQuorumGroups");
  });

  it("AC4: .onError right after the quorum, .onJoinError does not compile", () => {
    const joined = scores().joinQuorum({ min: 2 });
    joined.onError(StepError, toFinish(ScoreReviewFailedWorkflowFinish)).toAgent(ScoreSummaryAgent);
    // @ts-expect-error — the join's handler is `.onError`: `.onJoinError` is gone (#1281)
    joined.onJoinError(StepError, toFinish(ScoreReviewFailedWorkflowFinish));
    expectTypeOf(joined).toHaveProperty("onError");
  });
});

describe("#279 AC14: what follows .joinQuorum(…)", () => {
  it("min below the agents: every single answer is optional", () => {
    const joined = fit().joinQuorum({ min: 2 });
    joined.toAgent(FitSummaryAgent);
    expectTypeOf(joined).toHaveProperty("toAgent");
  });

  it("min equal to the agents: required answers are allowed", () => {
    const joined = fit().joinQuorum({ min: 3 });
    joined.toAgent(FitSummaryAgent);
    expectTypeOf(joined).toHaveProperty("toAgent");
  });

  it("one output class of several agents stays a list", () => {
    scores().joinQuorum({ min: 2 }).toAgent(ScoreSummaryAgent);
    expectTypeOf(scores()).toHaveProperty("joinQuorum");
  });
});

describe("#279 AC7 / AC13, #1284: groups continue their own path", () => {
  it(".joinQuorumGroups({ deadline }) is incomplete until a group: .onGroup([targets], options?, subPath)", () => {
    const groups = deal()
      .joinQuorumGroups({ deadline: seconds(60) })
      .onError(StepError, toFinish(QuickRejectWorkflowFinish))
      .onGroup([LegalAgent, DealCriticAgent], { priority: 1 }, toAgent(FullReviewAgent))
      .onGroup([AuditorAgent], toAction(OpenDealRoomAction).toFinish(DealRoomOpenedWorkflowFinish))
      .onGroup([FastScreenAgent], { priority: 3 }, toFinish(QuickRejectWorkflowFinish));
    expectTypeOf(groups).toHaveProperty("onGroup");
    expectTypeOf(deal()).toHaveProperty("joinQuorumGroups");
    deal().joinQuorumGroups().onGroup([FastScreenAgent], toFinish(QuickRejectWorkflowFinish));
  });

  it("without a group it is no path; min / max do not apply; .onError is only before the first group", () => {
    const joining = deal().joinQuorumGroups({ deadline: seconds(60) });
    // @ts-expect-error — at least one .onGroup(…) makes it a path
    const incomplete: FlowPath = joining;
    expectTypeOf(incomplete).toBeObject();
    // @ts-expect-error — min / max do not apply to groups
    deal().joinQuorumGroups({ min: 1 });
    // @ts-expect-error — a bare number is no deadline
    deal().joinQuorumGroups({ deadline: 30 });
    // @ts-expect-error — working time needs the calendar that counts it (#1306)
    deal().joinQuorumGroups({ deadline: workDays(5) });
    deal().joinQuorumGroups({ deadline: workDays(5), calendar: OfficeCalendar });
    const joined = joining.onGroup([FastScreenAgent], toFinish(QuickRejectWorkflowFinish));
    // @ts-expect-error — .onError(E, …) stands before the first .onGroup(…), never after one
    joined.onError(StepError, toFinish(QuickRejectWorkflowFinish));
    // @ts-expect-error — no common continuation after the groups: each group continues its own path
    joined.toAgent(FullReviewAgent);
    // @ts-expect-error — targets are one or more classes
    joining.onGroup([], toFinish(QuickRejectWorkflowFinish));
    // @ts-expect-error — a group continues its own path: a path, not nothing
    joining.onGroup([FastScreenAgent]);
    expectTypeOf(joined).toHaveProperty("onGroup");
    expectTypeOf(joining).toHaveProperty("onError");
  });

  it("group(…) and .priority(n) are gone", () => {
    // @ts-expect-error — group(…).priority(n) is .onGroup([…], { priority: n }, subPath)
    const gone: unknown = builder.group;
    expectTypeOf(gone).toBeUnknown();
  });
});

describe("#279 AC6: @Arbitrate(…targets) checks the method; the options say how it decides", () => {
  it("the answer's type, the return type and one parameter", () => {
    @Arbiter({ name: "typed-score-arbiter", deps: [ExecutionContext] })
    class TypedScoreArbiter {
      constructor(readonly executionContext: ExecutionContext) {}

      @Arbitrate(ScoreAAgent)
      fromScoreA(answer: ScoreDto): boolean {
        return answer.score > this.executionContext.step.visitNumber;
      }

      @Arbitrate(ScoreBAgent)
      async fromScoreB(answer: ScoreDto): Promise<boolean> {
        return Promise.resolve(answer.score > 0);
      }

      // @ts-expect-error — score-c-agent answers ScoreDto, not CandidateDto
      @Arbitrate(ScoreCAgent)
      fromScoreC(answer: CandidateDto): boolean {
        return answer.name !== "";
      }

      // @ts-expect-error — an arbiter answers whether the answer counts: a boolean
      @Arbitrate(ScoreAAgent)
      scoreText(answer: ScoreDto): string {
        return String(answer.score);
      }

      // @ts-expect-error — one parameter, the answer
      @Arbitrate(ScoreBAgent)
      fromTwo(answer: ScoreDto, extra: string): boolean {
        return answer.score > extra.length;
      }
    }
    expectTypeOf(TypedScoreArbiter).toBeConstructibleWith({} as ExecutionContext);
  });

  it("the other strategy's options do not compile", () => {
    const criteria = [{ target: ScoreAAgent, prompt: "p" }] as const;
    const model = { name: "y-arbiter", model: "m", prompt: "p" } as const;
    const deps = [ExecutionContext] as const;
    // @ts-expect-error — a code arbiter has no criteria: its methods judge
    Arbiter({ name: "x-arbiter", criteria, deps: [] }).bind(null);
    // @ts-expect-error — a model arbiter needs its criteria
    Arbiter(model);
    // @ts-expect-error — a model arbiter has no deps
    Arbiter({ ...model, criteria, deps });
    // @ts-expect-error — `decidedBy` is gone: criteria or @Arbitrate methods decide how it decides
    Arbiter({ name: "z-arbiter", decidedBy: "code" });
    expectTypeOf(Arbiter).toBeFunction();
  });

  it("@Arbitrate(A, B) takes the union of their answers; the removed @OnAnswer is gone (#1283)", () => {
    @Arbiter({ name: "union-arbiter" })
    class UnionArbiter {
      @Arbitrate(ScoreAAgent, ScoreBAgent)
      isMeaningful(answer: ArbitratedAnswerOf<[typeof ScoreAAgent, typeof ScoreBAgent]>): boolean {
        expectTypeOf(Metadata.createdBy(answer)).toEqualTypeOf<
          typeof ScoreAAgent | typeof ScoreBAgent
        >();
        return answer.score > 0;
      }

      @Arbitrate(ScoreCAgent)
      isPlain(answer: ScoreDto): boolean {
        return answer.score > 0;
      }
    }
    expectTypeOf<ArbitratedAnswerOf<[typeof ScoreAAgent, typeof ScoreBAgent]>>().toEqualTypeOf<
      Tracked<ScoreDto, typeof ScoreAAgent> | Tracked<ScoreDto, typeof ScoreBAgent>
    >();
    expectTypeOf(UnionArbiter).toBeConstructibleWith();
    // @ts-expect-error — @OnAnswer is @Arbitrate(…targets)
    const removed: unknown = index.OnAnswer;
    expectTypeOf(removed).toBeUnknown();
  });

  it("the answer of an @ExternalTask, a text @Agent and a @Workflow target is typed (#1283b)", () => {
    expectTypeOf<ArbiterAnswerOf<typeof LegalSignOffExternalTask>>().toEqualTypeOf<SignOffDto>();
    expectTypeOf<
      ArbiterAnswerOf<typeof CommitteeNoteAgent>
    >().toEqualTypeOf<WorkflowFinishTextDto>();
    expectTypeOf<ArbiterAnswerOf<typeof CommitteeChildWorkflow>>().not.toBeNever();

    @Arbiter()
    class MixedArbiter {
      @Arbitrate(LegalSignOffExternalTask, FinanceDirectorExternalTask)
      isApproved(
        answer: ArbitratedAnswerOf<
          [typeof LegalSignOffExternalTask, typeof FinanceDirectorExternalTask]
        >,
      ): boolean {
        expectTypeOf(Metadata.createdBy(answer)).toEqualTypeOf<
          typeof LegalSignOffExternalTask | typeof FinanceDirectorExternalTask
        >();
        return answer.approved;
      }

      @Arbitrate(CommitteeNoteAgent)
      isNote(answer: WorkflowFinishTextDto): boolean {
        return answer.text !== "";
      }
    }
    expectTypeOf(MixedArbiter).toBeConstructibleWith();
  });

  it("model / modelProvider need ArbiterChatModel or ArbiterDecisionModel in deps; with one they compile (#1283, #1463)", () => {
    // @ts-expect-error — no ArbiterChatModel injected: a code arbiter has no model
    Arbiter({ name: "no-model-arbiter", model: "fast" });
    Arbiter({ name: "hybrid-arbiter", model: "fast", maxModelCalls: 2, deps: [ArbiterChatModel] });
    Arbiter();
    Arbiter({ deps: [ExecutionContext] });
    Arbiter({
      name: "deciding-arbiter",
      model: "fast",
      maxModelCalls: 2,
      deps: [ArbiterDecisionModel],
    });
    expectTypeOf<ArbiterDecisionModel>().toHaveProperty("decide");
    expectTypeOf<ArbiterChatModel>().toHaveProperty("invoke");
    // the token names the kind: a chat model cannot decide, a decision model cannot chat
    expectTypeOf<ArbiterChatModel>().not.toHaveProperty("decide");
    expectTypeOf<ArbiterDecisionModel>().not.toHaveProperty("invoke");
  });
});
