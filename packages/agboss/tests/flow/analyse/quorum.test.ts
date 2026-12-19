import { describe, expect, it } from "vitest";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import {
  Arbiter,
  ArbiterChatModel,
  ArbiterDecisionModel,
  Arbitrate,
} from "../../../src/flow/decorators/arbiter.js";
import { DecidedBy } from "../../../src/flow/decorators/router.js";
import { Workflow, type WorkflowOptions } from "../../../src/flow/decorators/workflow.js";
import { listOf, optional } from "../../../src/flow/dto-wrappers.js";
import {
  AuditorAgent,
  BoardSearchAgent,
  CompanySearchWorkflowStart,
  CompanyShortlistAgent,
  CompanyShortlistWorkflowFinish,
  CompanyVetAgent,
  CultureScoreAgent,
  DealCriticAgent,
  DealWorkflowStart,
  FitReviewWorkflowStart,
  FitSummaryAgent,
  FitSummaryWorkflowFinish,
  FullReviewAgent,
  LegalAgent,
  QuickRejectWorkflowFinish,
  DueDiligenceReportWorkflowFinish,
  SalaryFitAgent,
  ScoreAAgent,
  ScoreBAgent,
  ScoreCAgent,
  SkillsScoreAgent,
  FastScreenAgent,
  OpenDealRoomAction,
} from "../fixtures/quorum-agents.js";
import {
  CandidateDto,
  CultureScoreDto,
  DealCritiqueDto,
  FitSummaryDto,
  LegalReviewDto,
  SalaryFitDto,
  ScoreDto,
  SkillsScoreDto,
} from "../fixtures/quorum-dtos.js";
import {
  CandidateReviewWorkflow,
  CompanySearchWorkflow,
  ConvincingReasonArbiter,
  DueDiligenceArbiter,
  DueDiligenceWorkflow,
  FitReviewWorkflow,
  GoodScoreArbiter,
  ValidScoreArbiter,
} from "../fixtures/quorum.fixture.js";
import { minutes, seconds, workDays, workHours, Ttl, days } from "../../../src/units/index.js";
import { WorkingCalendar } from "../../../src/index.js";
import { TEL_AVIV } from "../../calendar/helpers.js";
import { onAgent, onStart, side, toAction, toAgent, toFinish } from "../fixtures/paths.js";
import { inline } from "../../../src/index.js";
import { TestDecisionsModelProvider } from "../../../src/testing/test-model-provider.js";

/** #279 PR 1 — quorums in the analyser: impossible quorums, what `.returns` may promise, arbiters. */

type Flow = WorkflowOptions["flow"];

let count = 0;
function workflowWith(flow: Flow): abstract new () => unknown {
  count += 1;
  @Workflow({
    defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
    name: `quorum-case-${String(count)}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow,
    executionLimits: { maxSteps: 60 },
  })
  class QuorumCaseWorkflow {}
  return QuorumCaseWorkflow;
}

/** The violations of a flow, messages without the (numbered) workflow's name. */
const errorsOf = (flow: Flow) =>
  checkWorkflow(workflowWith(flow)).errors.map(({ code, message }) => ({
    code,
    message: message.replace(/^quorum-case-\d+-workflow: /, ""),
  }));
const codesOf = (flow: Flow): readonly string[] => errorsOf(flow).map((found) => found.code);

@Agent({
  name: "skills-reader-agent",
  description: "Needs the skills score",
  prompt: inline("Read."),
  model: "moonshotai/kimi-k2.6",
  input: {
    skills: SkillsScoreDto,
    culture: optional(CultureScoreDto),
    salary: optional(SalaryFitDto),
  },
  output: FitSummaryDto,
})
class SkillsReaderAgent {}

/** The fit launch, its quorum and the values it names. */
const fitLaunch = () =>
  onStart(FitReviewWorkflowStart).inParallel([
    toAgent(SkillsScoreAgent),
    toAgent(CultureScoreAgent),
    toAgent(SalaryFitAgent),
  ]);
const searched = () =>
  onStart(CompanySearchWorkflowStart)
    .toAgent(BoardSearchAgent)
    .forEachItem(toAgent(CompanyVetAgent), { takeFirst: 50 });
const shortlisted = (joined: ReturnType<typeof searched>) =>
  joined.toAgent(CompanyShortlistAgent).toFinish(CompanyShortlistWorkflowFinish);

const dealLaunch = () =>
  onStart(DealWorkflowStart).inParallel([
    toAgent(LegalAgent),
    toAgent(DealCriticAgent),
    toAgent(DealCriticAgent),
    toAgent(FastScreenAgent),
  ]);
const reviewPath = () => onAgent(FullReviewAgent).toFinish(DueDiligenceReportWorkflowFinish);

describe("#279: the issue's quorums pass the analyser", () => {
  it.each([
    CandidateReviewWorkflow,
    FitReviewWorkflow,
    CompanySearchWorkflow,
    DueDiligenceWorkflow,
  ])("%o has no violation", (workflow) => {
    expect(checkWorkflow(workflow).errors).toEqual([]);
  });
});

describe("#279 AC14: what the counted answers give after .joinQuorum({ min })", () => {
  it("a consumer of a single answer the quorum may leave out is [input.missing-on-path]", () => {
    const flow = [
      fitLaunch()
        .joinQuorum({ min: 2 })
        .toAgent(SkillsReaderAgent)
        .toFinish(FitSummaryWorkflowFinish),
    ];
    expect(errorsOf(flow)).toEqual([
      {
        code: "input.missing-on-path",
        message:
          "skills-reader-agent.skills (SkillsScoreDto) is not produced on the path fit-review-workflow-start → skills-reader-agent (skills-score-agent may be left out of the quorum) — make it optional(SkillsScoreDto) or listOf(SkillsScoreDto)",
      },
    ]);
  });

  it("with min equal to the agents launched a required value is allowed", () => {
    const flow = [
      fitLaunch()
        .joinQuorum({ min: 3 })
        .toAgent(SkillsReaderAgent)
        .toFinish(FitSummaryWorkflowFinish),
    ];
    expect(codesOf(flow)).toEqual([]);
  });
});

describe("#279 AC8: only counted answers enter the scope — what a consumer may require", () => {
  it("a required field whose producer may be left out: missing-on-path with the fix", () => {
    const flow = [
      fitLaunch()
        .joinQuorum({ min: 2 })
        .toAgent(SkillsReaderAgent)
        .toFinish(FitSummaryWorkflowFinish),
    ];
    expect(errorsOf(flow)).toEqual([
      {
        code: "input.missing-on-path",
        message:
          "skills-reader-agent.skills (SkillsScoreDto) is not produced on the path fit-review-workflow-start → skills-reader-agent (skills-score-agent may be left out of the quorum) — make it optional(SkillsScoreDto) or listOf(SkillsScoreDto)",
      },
    ]);
  });

  it("a counted answer nobody reads is flow.unused-output", () => {
    const flow = [
      onStart(FitReviewWorkflowStart)
        .inParallel([toAgent(ScoreAAgent), toAgent(ScoreBAgent), toAgent(SkillsScoreAgent)])
        .joinQuorum({ min: 2 })
        .toAgent(FitSummaryAgent)
        .toFinish(FitSummaryWorkflowFinish),
    ];
    expect(codesOf(flow)).toContain("flow.unused-output");
  });
});

describe("#279: an impossible quorum fails assembly", () => {
  it("min above the agents launched", () => {
    const flow = [
      fitLaunch()
        .joinQuorum({ min: 4 })
        .toAgent(FitSummaryAgent)
        .toFinish(FitSummaryWorkflowFinish),
    ];
    expect(errorsOf(flow)).toEqual([
      {
        code: "flow.quorum-impossible",
        message:
          "fit-review-workflow-start → inParallel(skills-score-agent, culture-score-agent, salary-fit-agent): .joinQuorum({ min: 4 }) needs 4 counted answers, but the launch runs 3 agents — lower min, or launch more",
      },
    ]);
  });

  it("per item: min above maxItems", () => {
    const flow = [shortlisted(searched().joinQuorum({ min: 60 }))];
    expect(codesOf(flow)).toEqual(["flow.quorum-impossible"]);
  });

  it("a group listing an agent not launched, or more copies than launched", () => {
    const flow = [
      dealLaunch()
        .joinQuorumGroups()
        .onGroup([DealCriticAgent, DealCriticAgent, DealCriticAgent], toAgent(FullReviewAgent))
        .onGroup([AuditorAgent], toFinish(QuickRejectWorkflowFinish))
        .onGroup([FastScreenAgent], toFinish(QuickRejectWorkflowFinish)),
      reviewPath(),
    ];
    const impossible = errorsOf(flow).filter((found) => found.code === "flow.quorum-impossible");
    expect(impossible.map((found) => found.message.replace(/^.*: \.onGroup/, ".onGroup"))).toEqual([
      ".onGroup([auditor-agent], …) lists auditor-agent, which the launch does not run — it can never complete; list targets of the launch",
      ".onGroup([deal-critic-agent, deal-critic-agent, deal-critic-agent], …) needs 3 counted deal-critic-agent answers, but the launch runs 2 — it can never complete",
    ]);
  });
});

describe("#279 AC7 / AC13: groups continue their own paths, shapes from the launch", () => {
  it("a group without a continuation leads nowhere", () => {
    const flow = [dealLaunch().joinQuorumGroups().onGroup([FastScreenAgent], side())];
    expect(codesOf(flow)).toContain("graph.dead-end");
  });

  it("a join of groups without a group leads nowhere", () => {
    const flow = [dealLaunch().joinQuorumGroups({ deadline: minutes(1) })];
    expect(errorsOf(flow).map((found) => found.message.replace(/^[^:]*: /, ""))).toContain(
      ".joinQuorumGroups(…) has no .onGroup(…) — continue each group with .onGroup([targets], subPath)",
    );
  });

  it("a node reached from two groups is continued once — its own path", () => {
    const toReview = () => toAgent(FullReviewAgent).toFinish(DueDiligenceReportWorkflowFinish);
    const flow = [
      dealLaunch()
        .joinQuorumGroups()
        .onGroup([LegalAgent, DealCriticAgent], toReview())
        .onGroup([DealCriticAgent, DealCriticAgent], toReview())
        .onGroup([FastScreenAgent], toFinish(QuickRejectWorkflowFinish)),
    ];
    expect(codesOf(flow)).toContain("flow.continuation-twice");
  });
});

// ── arbiters ──

@Arbiter({
  name: "partial-score-arbiter",
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("Count an answer only if it meets its criterion."),
  criteria: [
    { target: ScoreAAgent, prompt: "A score" },
    { target: ScoreBAgent, prompt: "Risks" },
    { target: ScoreBAgent, prompt: "Risks again" },
    { target: LegalAgent, prompt: "Legal risks" },
  ],
})
class PartialScoreArbiter {}

@Arbiter({ name: "two-methods-arbiter" })
class TwoMethodsArbiter {
  @Arbitrate(ScoreAAgent)
  fromScoreA(answer: ScoreDto): boolean {
    return answer.score > 0;
  }

  @Arbitrate(ScoreAAgent)
  checkScoreA(answer: ScoreDto): boolean {
    return answer.score < 11;
  }

  @Arbitrate(ScoreBAgent)
  fromScoreB(answer: ScoreDto): boolean {
    return answer.score > 0;
  }
}

@Arbiter({ name: "one-method-arbiter" })
class OneMethodArbiter {
  @Arbitrate(ScoreAAgent, ScoreBAgent, ScoreCAgent)
  isMeaningful(answer: ScoreDto): boolean {
    return answer.score > 0;
  }
}

@Arbiter({
  name: "Badly_Named",
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("Judge."),
  criteria: [
    { target: ScoreAAgent, prompt: "A score" },
    { target: ScoreBAgent, prompt: "Risks" },
    { target: ScoreCAgent, prompt: "A verdict" },
  ],
})
class BadlyNamedArbiter {}

// `model` without `ArbiterChatModel` in `deps` (plain JS reaches it past the types)
const modelWithoutArbiterModel = (options: Record<string, unknown>) => {
  @Arbiter(options as never)
  class UntypedArbiter {
    @Arbitrate(ScoreAAgent, ScoreBAgent, ScoreCAgent)
    isMeaningful(answer: ScoreDto): boolean {
      return answer.score > 0;
    }
  }
  return UntypedArbiter;
};

class UndecoratedArbiter {
  readonly note = "no decorator";
}

const scored = (arbiter: unknown) => [
  onStart(FitReviewWorkflowStart)
    .inParallel([toAgent(ScoreAAgent), toAgent(ScoreBAgent), toAgent(ScoreCAgent)])
    .arbitratedBy(arbiter)
    .joinQuorum({ min: 2 })
    .toAgent(FitSummaryAgent)
    .toFinish(FitSummaryWorkflowFinish),
];

/** The arbiter violations of a launch of the three scores, messages without the workflow's name. */
const arbiterErrorsOf = (arbiter: unknown) =>
  errorsOf(scored(arbiter))
    .filter((found) => found.code.startsWith("arbiter.") || found.code === "name.not-kebab-case")
    .map(({ code, message }) => ({ code, message }));

const LAUNCH =
  "fit-review-workflow-start → inParallel(score-a-agent, score-b-agent, score-c-agent)";

describe("#279 AC5: a model arbiter covers every agent of its launch by a criterion", () => {
  it("unhandled agent, agent not in the launch, two criteria for one agent", () => {
    expect(arbiterErrorsOf(PartialScoreArbiter)).toEqual([
      {
        code: "arbiter.duplicate-target",
        message:
          "partial-score-arbiter has 2 criteria for ScoreBAgent — one criterion per target class",
      },
      {
        code: "arbiter.unhandled-target",
        message: `partial-score-arbiter has no criterion for ScoreCAgent for this launch (${LAUNCH}) — add one — its prompt never stands in; a target that needs no real check gets "Any non-empty answer"`,
      },
      {
        code: "arbiter.unknown-target",
        message: `partial-score-arbiter has a criterion for LegalAgent, but ${LAUNCH} does not launch LegalAgent — remove it`,
      },
    ]);
  });

  it("a criterion covers every item of a per-item launch", () => {
    const flow = [
      shortlisted(searched().arbitratedBy(ConvincingReasonArbiter).joinQuorum({ min: 5 })),
    ];
    expect(codesOf(flow)).toEqual([]);
  });

  it("a criterion covers every copy of a repeated agent", () => {
    const flow = [
      dealLaunch()
        .arbitratedBy(DueDiligenceArbiter)
        .joinQuorumGroups()
        .onGroup(
          [LegalAgent, DealCriticAgent],
          toAgent(FullReviewAgent).toFinish(DueDiligenceReportWorkflowFinish),
        )
        .onGroup([FastScreenAgent], toFinish(QuickRejectWorkflowFinish)),
    ];
    expect(codesOf(flow)).toEqual(["arbiter.unknown-target"]); // the arbiter also judges auditor-agent
  });

  it("the arbiter must be decorated, and named in kebab-case", () => {
    expect(arbiterErrorsOf(UndecoratedArbiter)).toEqual([
      {
        code: "arbiter.not-an-arbiter",
        message:
          ".arbitratedBy(UndecoratedArbiter): UndecoratedArbiter has no @Arbiter decorator — decorate it with @Arbiter({ … })",
      },
    ]);
    expect(arbiterErrorsOf(BadlyNamedArbiter)).toEqual([
      {
        code: "name.not-kebab-case",
        message: '"Badly_Named" on @Arbiter — a name is kebab-case: "badly-named"',
      },
    ]);
  });

  it("a good arbiter adds nothing", () => {
    expect(arbiterErrorsOf(ValidScoreArbiter)).toEqual([]);
  });
});

describe("#279 AC6: a code arbiter has one @Arbitrate(Agent) method per agent", () => {
  it("unhandled target, two methods for one class", () => {
    expect(arbiterErrorsOf(TwoMethodsArbiter)).toHaveLength(2);
    expect(arbiterErrorsOf(TwoMethodsArbiter)).toEqual(
      expect.arrayContaining([
        {
          code: "arbiter.unhandled-target",
          message: `two-methods-arbiter has no @Arbitrate(ScoreCAgent) method for this launch (${LAUNCH}) — add the method`,
        },
        {
          code: "arbiter.duplicate-target",
          message:
            "two-methods-arbiter has 2 @Arbitrate(ScoreAAgent) methods (fromScoreA, checkScoreA) — one method per target class; share a rule through a private method",
        },
      ]),
    );
  });

  it("a variadic @Arbitrate(A, B, C) method covers every target it names", () => {
    expect(arbiterErrorsOf(OneMethodArbiter)).toEqual([]);
  });
});

describe("#1283b: a code arbiter has a model only when it injects an arbiter model", () => {
  it("model or modelProvider without ArbiterChatModel in deps is refused; with it, it passes", () => {
    expect(
      arbiterErrorsOf(modelWithoutArbiterModel({ name: "no-model-arbiter", model: "fast" })),
    ).toEqual([
      {
        code: "arbiter.model-without-arbiter-model",
        message:
          "no-model-arbiter names model but does not inject ArbiterChatModel or ArbiterDecisionModel — add one to deps (a hybrid arbiter), or drop model (a code arbiter has no model)",
      },
    ]);
    expect(
      arbiterErrorsOf(
        modelWithoutArbiterModel({
          name: "provider-arbiter",
          model: "fast",
          modelProvider: Object,
          deps: [],
        }),
      ).map(({ code, message }) => [code, message]),
    ).toEqual([
      [
        "arbiter.model-without-arbiter-model",
        "provider-arbiter names model and modelProvider but does not inject ArbiterChatModel or ArbiterDecisionModel — add one to deps (a hybrid arbiter), or drop model and modelProvider (a code arbiter has no model)",
      ],
    ]);
    expect(
      arbiterErrorsOf(
        modelWithoutArbiterModel({
          name: "hybrid-arbiter",
          model: "fast",
          deps: [ArbiterChatModel],
        }),
      ).map(({ code }) => code),
    ).not.toContain("arbiter.model-without-arbiter-model");
  });
});

describe("#1282: an arbiter of an .inParallel([…]) or .forEachItem(…) launch", () => {
  const parallel = (branches: readonly ReturnType<typeof toAgent>[]) => [
    onStart(FitReviewWorkflowStart)
      .inParallel(branches)
      .arbitratedBy(ValidScoreArbiter)
      .joinQuorum({ min: 2 })
      .toAgent(FitSummaryAgent)
      .toFinish(FitSummaryWorkflowFinish),
  ];

  it("judges the branches of .inParallel([…]) as it does those of .inParallel(…)", () => {
    const flow = parallel([toAgent(ScoreAAgent), toAgent(ScoreBAgent), toAgent(ScoreCAgent)]);

    expect(errorsOf(flow).filter(({ code }) => code.startsWith("arbiter."))).toEqual([]);
  });

  it("a target of the launch the arbiter has no criterion for is unhandled; one it names and the launch lacks is unknown", () => {
    const flow = parallel([toAgent(ScoreAAgent), toAgent(ScoreBAgent)]);

    expect(
      errorsOf(flow)
        .filter(({ code }) => code.startsWith("arbiter."))
        .map(({ code }) => code),
    ).toEqual(["arbiter.unknown-target"]);
  });

  it("a void @Action branch gives the arbiter nothing to judge", () => {
    const flow = parallel([toAgent(ScoreAAgent), toAction(OpenDealRoomAction)]);

    expect(errorsOf(flow).filter(({ code }) => code === "arbiter.branch-has-no-output")).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("an @Action without an output") as unknown,
      }),
    ]);
  });
});

describe("#1306: [calendar.required-for-working-duration]", () => {
  @WorkingCalendar({ name: "quorum-office-working-calendar", week: TEL_AVIV })
  class QuorumOfficeCalendar {}

  class NotACalendar {
    readonly name = "plain";
  }

  const withQuorum = (options: object) => [
    fitLaunch()
      .joinQuorum({ min: 1, ...options })
      .toAgent(FitSummaryAgent)
      .toFinish(FitSummaryWorkflowFinish),
  ];

  it("a working deadline without a calendar fails assembly, naming the join", () => {
    expect(errorsOf(withQuorum({ deadline: workDays(5) }))).toEqual([
      {
        code: "calendar.required-for-working-duration",
        message:
          "fit-review-workflow-start → inParallel(skills-score-agent, culture-score-agent, salary-fit-agent): .joinQuorum({ deadline: 5 working days }) is working time and needs the calendar that counts it — add calendar: YourWorkingCalendar (a @WorkingCalendar class)",
      },
    ]);
  });

  it("with a @WorkingCalendar class it passes; the class need not be listed in providers", () => {
    expect(errorsOf(withQuorum({ deadline: workDays(5), calendar: QuorumOfficeCalendar }))).toEqual(
      [],
    );
  });

  it("a plain deadline needs no calendar", () => {
    expect(errorsOf(withQuorum({ deadline: seconds(30) }))).toEqual([]);
  });

  it("a calendar that is no @WorkingCalendar class is [working-calendar.invalid]", () => {
    expect(codesOf(withQuorum({ deadline: workHours(2), calendar: NotACalendar }))).toEqual([
      "working-calendar.invalid",
    ]);
  });

  it("the same rule holds for .joinQuorumGroups(…)", () => {
    const groups = (options: object) => [
      onStart(FitReviewWorkflowStart)
        .inParallel([toAgent(SkillsScoreAgent), toAgent(CultureScoreAgent)])
        .joinQuorumGroups(options)
        .onGroup([SkillsScoreAgent], toAgent(FitSummaryAgent).toFinish(FitSummaryWorkflowFinish))
        .onGroup([CultureScoreAgent], toAgent(FitSummaryAgent).toFinish(FitSummaryWorkflowFinish)),
    ];

    const calendarCodes = (options: object) =>
      codesOf(groups(options)).filter((code) => code.includes("calendar"));

    expect(calendarCodes({ deadline: workHours(4) })).toEqual([
      "calendar.required-for-working-duration",
    ]);
    expect(calendarCodes({ deadline: workHours(4), calendar: QuorumOfficeCalendar })).toEqual([]);
  });
});

describe("#1457 an arbiter's violations name the arbiter and say what is wrong", () => {
  const violationsOf = (arbiter: unknown) =>
    checkWorkflow(workflowWith(scored(arbiter)))
      .errors.filter(
        ({ code }) =>
          code.startsWith("arbiter.") ||
          code.startsWith("limits.max-model-calls") ||
          code === "name.not-kebab-case",
      )
      .map(({ code, message, nodes }) => ({
        code,
        nodes,
        message: message.replace(/^[a-z0-9-]+-workflow: /u, ""),
      }));

  it("coverage, duplicates and a misnamed arbiter name the arbiter; a missing decorator names none", () => {
    expect(violationsOf(PartialScoreArbiter).map(({ code, nodes }) => ({ code, nodes }))).toEqual([
      { code: "arbiter.duplicate-target", nodes: ["partial-score-arbiter"] },
      { code: "arbiter.unhandled-target", nodes: ["partial-score-arbiter"] },
      { code: "arbiter.unknown-target", nodes: ["partial-score-arbiter"] },
    ]);
    expect(violationsOf(TwoMethodsArbiter).map(({ code, nodes }) => ({ code, nodes }))).toEqual([
      { code: "arbiter.duplicate-target", nodes: ["two-methods-arbiter"] },
      { code: "arbiter.unhandled-target", nodes: ["two-methods-arbiter"] },
    ]);
    expect(violationsOf(BadlyNamedArbiter).map(({ code, nodes }) => ({ code, nodes }))).toEqual([
      { code: "name.not-kebab-case", nodes: ["Badly_Named"] },
    ]);
    expect(violationsOf(UndecoratedArbiter).map(({ code, nodes }) => ({ code, nodes }))).toEqual([
      { code: "arbiter.not-an-arbiter", nodes: [] },
    ]);
  });

  it("names what the code arbiter names without a model to call", () => {
    const messageOf = (options: Record<string, unknown>) =>
      violationsOf(modelWithoutArbiterModel({ name: "no-model-arbiter", ...options }));

    expect(messageOf({ modelProvider: Object })).toEqual([
      {
        code: "arbiter.model-without-arbiter-model",
        nodes: ["no-model-arbiter"],
        message:
          "no-model-arbiter names modelProvider but does not inject ArbiterChatModel or ArbiterDecisionModel — add one to deps (a hybrid arbiter), or drop modelProvider (a code arbiter has no model)",
      },
    ]);
    expect(messageOf({ model: "fast", modelProvider: Object })[0]?.message).toContain(
      "names model and modelProvider but",
    );
  });

  it("a code arbiter that injects both kinds of model is refused, one that injects one is held to maxModelCalls", () => {
    const hybrid = (options: Record<string, unknown>) =>
      violationsOf(modelWithoutArbiterModel({ name: "hybrid-arbiter", ...options }));

    expect(hybrid({ deps: [ArbiterChatModel, ArbiterDecisionModel], maxModelCalls: 2 })).toEqual([
      {
        code: "arbiter.both-model-kinds",
        nodes: ["hybrid-arbiter"],
        message:
          "hybrid-arbiter injects ArbiterChatModel and ArbiterDecisionModel — an arbiter calls one model of one kind: keep the token of the kind its @Arbitrate methods call",
      },
    ]);
    expect(hybrid({ deps: [ArbiterChatModel], maxModelCalls: 2 })).toEqual([]);
    expect(hybrid({ deps: [ArbiterDecisionModel], maxModelCalls: 2 })).toEqual([]);
    expect(hybrid({ deps: [ArbiterChatModel] })).toMatchInlineSnapshot(`
      [
        {
          "code": "limits.max-model-calls-required",
          "message": "hybrid-arbiter (code @Arbiter): it asks its own model, so it needs maxModelCalls — a whole number from 1: the model calls one run of its code may make",
          "nodes": [
            "hybrid-arbiter",
          ],
        },
      ]
    `);
    expect(hybrid({ deps: [ArbiterChatModel], maxModelCalls: 0 })).toMatchInlineSnapshot(`
      [
        {
          "code": "limits.max-model-calls-invalid",
          "message": "hybrid-arbiter (code @Arbiter): maxModelCalls is 0, not a whole number from 1",
          "nodes": [
            "hybrid-arbiter",
          ],
        },
      ]
    `);
    expect(modelWithoutArbiterModel({ name: "plain-code-arbiter" })).toBeDefined();
    expect(violationsOf(modelWithoutArbiterModel({ name: "plain-code-arbiter" }))).toEqual([]);
  });

  it("an @Action without an output among the branches names the arbiter; a text agent among them is no violation", () => {
    @Agent({
      name: "plain-text-agent",
      description: "Answers text",
      prompt: inline("Answer."),
      model: "moonshotai/kimi-k2.6",
    })
    class PlainTextAgent {}

    const launched = (branch: ReturnType<typeof toAgent>) => [
      onStart(FitReviewWorkflowStart)
        .inParallel([toAgent(ScoreAAgent), toAgent(ScoreBAgent), branch])
        .arbitratedBy(ValidScoreArbiter)
        .joinQuorum({ min: 2 })
        .toAgent(FitSummaryAgent)
        .toFinish(FitSummaryWorkflowFinish),
    ];
    const voids = (flow: ReturnType<typeof launched>) =>
      checkWorkflow(workflowWith(flow))
        .errors.filter(({ code }) => code === "arbiter.branch-has-no-output")
        .map(({ nodes }) => nodes);

    @Action({
      timeout: seconds(30),
      name: "scoring-action",
      description: "Scores a candidate by code",
      effect: "read-only",
      input: { candidate: CandidateDto },
      output: ScoreDto,
    })
    class ScoringAction {
      async execute(): Promise<ScoreDto> {
        await Promise.resolve();
        return { score: 1 };
      }
    }

    expect(voids(launched(toAction(OpenDealRoomAction)))).toEqual([["valid-score-arbiter"]]);
    expect(voids(launched(toAgent(PlainTextAgent)))).toEqual([]);
    // an @Action that gives an answer is judged like an agent
    expect(voids(launched(toAction(ScoringAction)))).toEqual([]);
  });
});
