import { describe, expect, it } from "vitest";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { EdgeKind } from "../../../src/flow/analyse/flow-graph.js";
import { MentionKind } from "../../../src/flow/analyse/walked-flow.js";
import { walkFlow } from "../../../src/flow/analyse/walk.js";
import { itemsOf, chooserOf } from "../../../src/flow/analyse/walk-parallel.js";
import { walkJoin } from "../../../src/flow/analyse/walk-launch.js";
import { isGroupsJoin, walkGroups } from "../../../src/flow/analyse/walk-quorum.js";
import { QuorumKind, StepKind, type PathSource, type Step } from "../../../src/flow/ast.js";
import { listOf, optional } from "../../../src/flow/dto-wrappers.js";
import type { PathBuilder } from "../../../src/flow/path-builder.js";
import {
  DraftKitAgent,
  DraftKitWorkflowFinish,
  EditKitAgent,
  KitRouter,
  KitWorkflowStart,
  ReviewKitAgent,
  SendKitAction,
  SentKitWorkflowFinish,
} from "../fixtures/kit.fixture.js";
import {
  HelpDeskRouter,
  HelpDeskWorkflowStart,
  LoyaltyOfferAgent,
  OrderLookupAgent,
  RefundPolicyAgent,
} from "../fixtures/launch.fixture.js";
import {
  AuditorAgent,
  BoardSearchAgent,
  CandidateReviewWorkflowStart,
  CompanySearchWorkflowStart,
  CompanyVetAgent,
  DealCriticAgent,
  DealWorkflowStart,
  DueDiligenceReportWorkflowFinish,
  FastScreenAgent,
  FullReviewAgent,
  LegalAgent,
  NotifyReviewerAction,
  QuickRejectWorkflowFinish,
  ScoreAAgent,
  ScoreBAgent,
  ScoreReviewWorkflowFinish,
  ScoreSummaryAgent,
} from "../fixtures/quorum-agents.js";
import { DueDiligenceArbiter } from "../fixtures/quorum.fixture.js";
import { CompanyDto } from "../fixtures/data-dtos.js";
import { OfferDraftDto, ShortlistDto } from "../fixtures/dtos.js";
import {
  onAction,
  onStart,
  side,
  skip,
  toAction,
  toAgent,
  toFinish,
  toRouter,
} from "../fixtures/paths.js";
import { asFixture } from "../../helpers/as-fixture.js";
import {
  KycFraudFinish,
  KycVerifiedFinish,
  KycWorkflow,
  OnboardedFinish,
  OnboardStart,
  OpenAccountAction,
} from "../runtime/fixtures/on-finish.workflow.js";

/**
 * #1457 (shard `flow-data`): the walk of a flow's paths — what it records of every step: the edges with what they carry,
 * the mentions and placements, the launches with their joins, and the dead ends it names.
 */

class Plain {
  readonly marker = true;
}

const walk = (...paths: readonly PathBuilder<PathSource>[]) =>
  walkFlow(paths.map((one) => ({ source: one.source, steps: one.steps })));

const keysOf = (value: object): readonly string[] => Object.keys(value).sort();

describe("an own path and a path from the start", () => {
  it("places every node at its depth, mentions each once and keeps the edges as written", () => {
    const path = onStart(KitWorkflowStart)
      .toAgent(DraftKitAgent)
      .toAction(SendKitAction)
      .toFinish(SentKitWorkflowFinish);
    const walked = walk(path);
    expect(walked.graph.starts).toEqual(["kit-workflow-start"]);
    expect(walked.placements).toStrictEqual(
      ["kit-workflow-start", "draft-kit-agent", "send-kit-action", "sent-kit-workflow-finish"].map(
        (node) => ({ node, depth: 0, path: path.source }),
      ),
    );
    expect(walked.mentions).toStrictEqual([
      { node: "draft-kit-agent", kind: MentionKind.Entry, isContinued: true },
      { node: "send-kit-action", kind: MentionKind.Entry, isContinued: true },
      { node: "sent-kit-workflow-finish", kind: MentionKind.Entry, isContinued: false },
    ]);
    expect(walked.graph.edges).toStrictEqual([
      {
        from: "draft-kit-agent",
        to: "send-kit-action",
        kind: EdgeKind.Next,
        writes: [{ shape: OfferDraftDto, isCase: false }],
      },
      {
        from: "kit-workflow-start",
        to: "draft-kit-agent",
        kind: EdgeKind.Next,
        writes: [{ shape: ShortlistDto, isCase: false }],
      },
      {
        from: "send-kit-action",
        to: "sent-kit-workflow-finish",
        kind: EdgeKind.Next,
        writes: [{ shape: expect.anything(), isCase: false }],
      },
    ]);
    expect(walked.violations).toEqual([]);
  });

  it("starts an own path at its node, mentioned as continued, and no start", () => {
    const path = onAction(SendKitAction).toFinish(SentKitWorkflowFinish);
    const walked = walk(path);
    expect(walked.graph.starts).toEqual([]);
    expect(walked.mentions[0]).toStrictEqual({
      node: "send-kit-action",
      kind: MentionKind.OwnPath,
      isContinued: true,
    });
    expect(walked.placements[0]).toStrictEqual({
      node: "send-kit-action",
      depth: 0,
      path: path.source,
    });
  });

  it("walks past a class that is no node: no placement, no start, the violation once", () => {
    const own = walk(onAction(Plain).toFinish(SentKitWorkflowFinish));
    expect(own.placements.map((one) => one.node)).toEqual(["sent-kit-workflow-finish"]);
    expect(own.mentions.map((one) => one.node)).toEqual(["sent-kit-workflow-finish"]);
    expect(own.graph.edges).toEqual([]);
    expect(own.violations.map((one) => one.code)).toEqual(["graph.not-a-node"]);
    const inner = walk(onStart(KitWorkflowStart).toAgent(Plain).toAction(SendKitAction));
    expect(inner.graph.edges).toEqual([]);
    expect(inner.placements.map((one) => one.node)).toEqual([
      "kit-workflow-start",
      "send-kit-action",
    ]);
  });
});

describe(".onError and .onRoute", () => {
  it("says an .onError path that reaches no node leads nowhere, naming the step it follows", () => {
    const walked = walk(
      onStart(KitWorkflowStart)
        .toAgent(DraftKitAgent)
        .onError(StepError, side())
        .toFinish(DraftKitWorkflowFinish),
    );
    expect(walked.violations).toEqual([
      {
        code: "graph.dead-end",
        message:
          "draft-kit-agent: .onError(StepError, …) leads nowhere — start it with toAction(…) or toFinish(…)",
        nodes: ["draft-kit-agent"],
      },
    ]);
    expect(walked.errorHandlers.map((one) => one.node)).toEqual(["draft-kit-agent"]);
  });

  it("says an .onError path of steps that name no node of its own leads nowhere", () => {
    const walked = walk(
      onStart(KitWorkflowStart)
        .toAgent(DraftKitAgent)
        .onError(
          StepError,
          side()
            .inParallel([toAgent(LegalAgent)])
            .join(),
        )
        .toFinish(DraftKitWorkflowFinish),
    );
    expect(walked.violations.map((one) => one.code)).toEqual(["graph.dead-end"]);
  });

  it("walks an .onError path one level deeper, its first edge carrying the error and no writes", () => {
    const walked = walk(
      onStart(KitWorkflowStart)
        .toAgent(DraftKitAgent)
        .onError(StepError, toAction(SendKitAction).toFinish(SentKitWorkflowFinish))
        .toFinish(DraftKitWorkflowFinish),
    );
    const caught = walked.graph.edges.find((one) => one.kind === EdgeKind.Error);
    expect(caught).toStrictEqual({
      from: "draft-kit-agent",
      to: "send-kit-action",
      kind: EdgeKind.Error,
      writes: [],
      error: StepError,
    });
    expect(walked.placements.find((one) => one.node === "send-kit-action")?.depth).toBe(1);
    expect(walked.violations).toEqual([]);
  });

  it("records no handler for a step that is no node, and no dead end", () => {
    const walked = walk(onStart(KitWorkflowStart).toAgent(Plain).onError(StepError, side()));
    expect(walked.errorHandlers).toEqual([]);
    expect(walked.violations.map((one) => one.code)).toEqual(["graph.not-a-node"]);
  });

  it("walks every route a level deeper and mentions it as continued when steps follow it", () => {
    const walked = walk(
      onStart(KitWorkflowStart)
        .toAgent(DraftKitAgent)
        .toRouter(KitRouter)
        .onRoute(toAgent(EditKitAgent).toFinish(DraftKitWorkflowFinish))
        .onRoute(toFinish(DraftKitWorkflowFinish)),
    );
    expect(walked.choices.map((one) => one.node)).toEqual(["kit-router"]);
    const routed = walked.graph.edges.filter((one) => one.kind === EdgeKind.Route);
    expect(routed.map((one) => [one.to, one.writes])).toEqual([
      ["draft-kit-workflow-finish", []],
      ["edit-kit-agent", []],
    ]);
    expect(walked.placements.filter((one) => one.depth === 1).map((one) => one.node)).toEqual([
      "edit-kit-agent",
      "draft-kit-workflow-finish",
      "draft-kit-workflow-finish",
    ]);
    expect(walked.mentions.slice(2)).toStrictEqual([
      { node: "edit-kit-agent", kind: MentionKind.Entry, isContinued: true },
      { node: "draft-kit-workflow-finish", kind: MentionKind.Entry, isContinued: false },
      { node: "draft-kit-workflow-finish", kind: MentionKind.Entry, isContinued: false },
    ]);
  });

  it("walks past a route to a class that is no node, and records no choice for a router that is none", () => {
    const toPlain = walk(
      onStart(KitWorkflowStart)
        .toAgent(DraftKitAgent)
        .toRouter(KitRouter)
        .onRoute(toAgent(Plain))
        .onRoute(toFinish(DraftKitWorkflowFinish)),
    );
    expect(toPlain.placements.map((one) => one.node)).not.toContain(undefined);
    expect(toPlain.mentions.map((one) => one.node)).not.toContain(undefined);
    const noRouter = walk(
      onStart(KitWorkflowStart).toRouter(Plain).onRoute(toFinish(DraftKitWorkflowFinish)),
    );
    expect(noRouter.choices).toEqual([]);
    expect(noRouter.graph.edges).toEqual([]);
  });
});

describe(".toOneOf and .onFinish", () => {
  const reviewed = () => onStart(KitWorkflowStart).toAgent(DraftKitAgent).toAgent(ReviewKitAgent);
  const child = () => onStart(OnboardStart).toWorkflow(KycWorkflow);

  it("names a .toOneOf branch that reaches no node, one level deeper", () => {
    const walked = walk(
      reviewed().toOneOf([side(), toAction(SendKitAction).toFinish(SentKitWorkflowFinish)]),
    );
    expect(walked.violations).toEqual([
      {
        code: "graph.dead-end",
        message:
          "review-kit-agent: a .toOneOf([…]) branch leads nowhere — continue it with .to…(…)",
        nodes: ["review-kit-agent"],
      },
    ]);
    const entered = walked.graph.edges.find((one) => one.to === "send-kit-action");
    expect(entered?.kind).toBe(EdgeKind.Case);
    expect(walked.placements.find((one) => one.node === "send-kit-action")?.depth).toBe(1);
  });

  it("gives an .onFinish branch the finish's output as a case value, keyed by the finish", () => {
    const walked = walk(
      child()
        .onFinish(KycVerifiedFinish, toAction(OpenAccountAction).toFinish(OnboardedFinish))
        .onFinish(KycFraudFinish, toFinish(OnboardedFinish)),
    );
    const cases = walked.graph.edges.filter((one) => one.kind === EdgeKind.Case);
    expect(cases.map((one) => [one.to, one.caseKey, one.writes.map((w) => w.isCase)])).toEqual([
      ["onboarded-workflow-finish", "kyc-fraud-workflow-finish", [true]],
      ["open-account-action", "kyc-verified-workflow-finish", [true]],
    ]);
    expect(walked.placements.filter((one) => one.depth === 1)).toHaveLength(3);
  });

  it("names an .onFinish branch that reaches no node", () => {
    const walked = walk(child().onFinish(KycVerifiedFinish, side()));
    expect(walked.violations.map((one) => [one.code, one.message, one.nodes])).toEqual([
      [
        "graph.dead-end",
        "kyc-workflow: .onFinish(KycVerifiedFinish, …) leads nowhere — continue it with .to…(…)",
        ["kyc-workflow"],
      ],
    ]);
  });

  it("gives an .onFinish of a class that is no finish no value and no key", () => {
    // the builder refuses such a class; a step written by hand reaches the walk as it is
    const raw = (finish: unknown) => {
      const base = child();
      const step = {
        kind: StepKind.OnFinish,
        finish,
        path: { steps: toFinish(OnboardedFinish).steps },
      } as never;
      return walkFlow([{ source: base.source, steps: [...base.steps, step] }]);
    };
    for (const finish of [SendKitAction, Plain]) {
      const [edge, ...rest] = raw(finish).graph.edges.filter((one) => one.kind === EdgeKind.Case);
      expect(rest).toEqual([]);
      expect(edge).toStrictEqual({
        from: "kyc-workflow",
        to: "onboarded-workflow-finish",
        kind: EdgeKind.Case,
        writes: [],
      });
    }
  });

  it("records no .onFinish after a step that is no node", () => {
    const walked = walk(
      onStart(OnboardStart)
        .toWorkflow(Plain)
        .onFinish(KycVerifiedFinish, toFinish(OnboardedFinish)),
    );
    expect(walked.onFinishes).toEqual([]);
  });
});

describe("a launch and its join", () => {
  const deal = () => onStart(DealWorkflowStart);

  it("lists the branches once with their copies, and carries what the launcher gave", () => {
    const walked = walk(
      deal()
        .inParallel([toAgent(LegalAgent), toAgent(DealCriticAgent), toAgent(DealCriticAgent)], {
          maxConcurrency: 2,
        })
        .join()
        .toAgent(FullReviewAgent)
        .toFinish(DueDiligenceReportWorkflowFinish),
    );
    const [launch] = walked.launches;
    expect(keysOf(launch ?? {})).toEqual([
      "branches",
      "call",
      "form",
      "isRouterLaunch",
      "launcher",
      "listed",
      "maxConcurrency",
    ]);
    expect(launch).toMatchObject({
      call: "inParallel",
      form: "in-parallel",
      launcher: "deal-workflow-start",
      listed: ["legal-agent", "deal-critic-agent", "deal-critic-agent"],
      maxConcurrency: 2,
      isRouterLaunch: false,
    });
    expect(launch?.branches.map((one) => [one.node, one.copies])).toEqual([
      ["legal-agent", 1],
      ["deal-critic-agent", 2],
    ]);
    const launched = walked.graph.edges.filter((one) => one.kind === EdgeKind.Launch);
    expect(launched.map((one) => keysOf(one))).toEqual([
      ["from", "kind", "launch", "to", "writes"],
      ["from", "kind", "launch", "to", "writes"],
    ]);
    expect(walked.placements.filter((one) => one.node === "deal-critic-agent")).toHaveLength(2);
    expect(walked.mentions.filter((one) => one.node === "deal-critic-agent")).toStrictEqual([
      { node: "deal-critic-agent", kind: MentionKind.Entry, isContinued: false },
      { node: "deal-critic-agent", kind: MentionKind.Entry, isContinued: false },
    ]);
    const joined = walked.graph.edges.find((one) => one.kind === EdgeKind.Join);
    expect(keysOf(joined ?? {})).toEqual(["from", "join", "kind", "launch", "to", "writes"]);
    // a plain `.join()` carries no quorum, not even an empty one
    expect(keysOf(joined?.join ?? {})).toEqual(["groups", "launch", "values"]);
    expect(walked.violations).toEqual([]);
  });

  it("says a launch is followed by .join(), naming the launcher", () => {
    const walked = walk(deal().inParallel([toAgent(LegalAgent)]));
    expect(walked.violations).toEqual([
      {
        code: "launch.join-required",
        message:
          "deal-workflow-start: a parallel launch is followed by .join() — the branches' values meet there",
        nodes: ["deal-workflow-start"],
      },
    ]);
    // a joined launch, and a node that follows a launch's join, say nothing
    expect(
      walk(
        deal()
          .inParallel([toAgent(LegalAgent)])
          .join()
          .toAgent(FullReviewAgent),
      ).violations,
    ).toEqual([]);
  });

  it("drops a branch that is no node, and launches nothing when none is", () => {
    const some = walk(
      deal()
        .inParallel([toAgent(Plain), toAgent(LegalAgent)])
        .join()
        .toAgent(FullReviewAgent),
    );
    expect(some.launches[0]?.listed).toEqual(["legal-agent"]);
    expect(some.mentions.map((one) => one.node)).not.toContain(undefined);
    const none = walk(deal().inParallel([toAgent(Plain)]));
    expect(none.launches).toEqual([]);
    expect(none.graph.edges).toEqual([]);
    expect(none.mentions).toEqual([]);
    expect(none.placements.map((one) => one.node)).toEqual(["deal-workflow-start"]);
    // after a step that is no node
    const lost = walk(
      deal()
        .toAgent(Plain)
        .inParallel([toAgent(LegalAgent)]),
    );
    expect(lost.launches).toEqual([]);
    expect(lost.graph.edges).toEqual([]);
  });

  it("marks a branch with skip() optional, and one listed with different skips", () => {
    const walked = walk(
      deal()
        .inParallel([
          toAgent(LegalAgent).onError(StepError, skip()),
          toAgent(LegalAgent).onError(StepError, skip()),
          toAgent(DealCriticAgent),
          toAgent(DealCriticAgent).onError(StepError, skip()),
        ])
        .join()
        .toAgent(FullReviewAgent),
    );
    const [launch] = walked.launches;
    expect(
      launch?.branches.map((one) => [
        one.node,
        one.copies,
        one.isOptional,
        one.alwaysRuns,
        one.skipDiffers,
      ]),
    ).toEqual([
      ["legal-agent", 2, true, false, undefined],
      ["deal-critic-agent", 2, false, true, true],
    ]);
    expect(keysOf(launch?.branches[0] ?? {})).toEqual([
      "alwaysRuns",
      "copies",
      "isOptional",
      "kind",
      "node",
      "skip",
    ]);
  });

  it("gives a per-item launch the list it runs over, its item, its bound or its slice", () => {
    const searched = () => onStart(CompanySearchWorkflowStart).toAgent(BoardSearchAgent);
    const taken = walk(
      searched()
        .forEachItem(toAgent(CompanyVetAgent), { takeFirst: 50 })
        .join()
        .toAgent(FullReviewAgent),
    );
    const [launch] = taken.launches;
    expect(keysOf(launch ?? {})).toEqual([
      "branches",
      "call",
      "form",
      "isRouterLaunch",
      "items",
      "launcher",
      "listed",
      "takeFirst",
    ]);
    expect(launch).toMatchObject({ call: "forEachItem", form: "for-each-item", takeFirst: 50 });
    expect(launch?.items?.kind).toBe(listOf(CompanyDto).kind);
    const [launched] = taken.graph.edges.filter((one) => one.kind === EdgeKind.Launch);
    expect(launched?.writes.map((one) => one.shape)).toEqual([launch?.items, CompanyDto]);
    const bounded = walk(
      searched()
        .forEachItem(toAgent(CompanyVetAgent), { maxItems: 5 })
        .join()
        .toAgent(FullReviewAgent),
    );
    expect(keysOf(bounded.launches[0] ?? {})).toEqual([
      "branches",
      "call",
      "form",
      "isRouterLaunch",
      "items",
      "launcher",
      "listed",
      "maxItems",
    ]);
    expect(bounded.launches[0]?.maxItems).toBe(5);
    // after a step that gives no list there is no list to run over
    const noList = walk(
      onStart(DealWorkflowStart)
        .forEachItem(toAgent(CompanyVetAgent), { maxItems: 5 })
        .join()
        .toAgent(FullReviewAgent),
    );
    expect(keysOf(noList.launches[0] ?? {})).toEqual([
      "branches",
      "call",
      "form",
      "isRouterLaunch",
      "launcher",
      "listed",
      "maxItems",
    ]);
  });

  it("gives a launch the arbiter that counts its answers", () => {
    const walked = walk(
      deal()
        .inParallel([toAgent(LegalAgent), toAgent(AuditorAgent)])
        .arbitratedBy(DueDiligenceArbiter)
        .joinQuorum({ min: 1 })
        .toAgent(FullReviewAgent),
    );
    expect(walked.launches[0]?.arbitratedBy).toBe(DueDiligenceArbiter);
    expect(walked.quorumJoins).toHaveLength(1);
  });

  it("enters the router of chooseMany first, as continued, and lists its routes", () => {
    const walked = walk(
      onStart(HelpDeskWorkflowStart)
        .inParallel([
          toAgent(OrderLookupAgent),
          toAgent(LoyaltyOfferAgent).onError(StepError, skip()),
          toRouter(HelpDeskRouter).chooseMany([toAgent(RefundPolicyAgent)]),
        ])
        .join()
        .toAgent(FullReviewAgent),
    );
    const [launch] = walked.launches;
    expect(launch?.launcher).toBe("help-desk-router");
    expect(launch?.isRouterLaunch).toBe(true);
    expect(launch?.chooser).toStrictEqual({ routes: ["refund-policy-agent"] });
    expect(launch?.branches.map((one) => [one.node, one.isOptional])).toEqual([
      ["order-lookup-agent", false],
      ["loyalty-offer-agent", true],
      ["refund-policy-agent", true],
    ]);
    expect(walked.mentions[0]).toStrictEqual({
      node: "help-desk-router",
      kind: MentionKind.Entry,
      isContinued: true,
    });
    const entered = walked.graph.edges.find((one) => one.to === "help-desk-router");
    expect(entered?.from).toBe("help-desk-workflow-start");
  });

  it("walks a join's .onError path one level deeper, its first edge carrying what the branches gave", () => {
    const walked = walk(
      deal()
        .inParallel([toAgent(LegalAgent)])
        .join()
        .onError(StepError, toAction(NotifyReviewerAction).toFinish(QuickRejectWorkflowFinish))
        .toAgent(FullReviewAgent),
    );
    const caught = walked.graph.edges.find((one) => one.kind === EdgeKind.JoinError);
    expect(keysOf(caught ?? {})).toEqual([
      "error",
      "from",
      "kind",
      "launch",
      "settled",
      "to",
      "writes",
    ]);
    expect(caught?.error).toBe(StepError);
    expect(walked.placements.find((one) => one.node === "notify-reviewer-action")?.depth).toBe(1);
    expect(walked.joinErrorHandlers.map((one) => one.node)).toEqual(["deal-workflow-start"]);
  });

  it("names a join's .onError path that reaches no node", () => {
    const walked = walk(
      deal()
        .inParallel([toAgent(LegalAgent)])
        .join()
        .onError(StepError, side())
        .toAgent(FullReviewAgent),
    );
    expect(walked.violations.filter((one) => one.code === "graph.dead-end")).toEqual([
      {
        code: "graph.dead-end",
        message:
          "deal-workflow-start: .onError(StepError, …) leads nowhere — start it with toAction(…) or toFinish(…)",
        nodes: ["deal-workflow-start"],
      },
    ]);
  });

  it("carries the quorum of .joinQuorum on the join edge", () => {
    const walked = walk(
      onStart(CandidateReviewWorkflowStart)
        .inParallel([toAgent(ScoreAAgent), toAgent(ScoreBAgent)])
        .joinQuorum({ min: 1 })
        .toAgent(ScoreSummaryAgent)
        .toFinish(ScoreReviewWorkflowFinish),
    );
    const joined = walked.graph.edges.find((one) => one.kind === EdgeKind.Join);
    expect(keysOf(joined?.join ?? {})).toEqual(["groups", "launch", "quorum", "values"]);
    expect(joined?.join?.quorum).toMatchObject({ kind: QuorumKind.Count, min: 1 });
  });
});

describe(".joinQuorumGroups and its groups", () => {
  const grouped = () =>
    onStart(DealWorkflowStart)
      .inParallel([toAgent(LegalAgent), toAgent(AuditorAgent), toAgent(FastScreenAgent)])
      .joinQuorumGroups({ deadline: 60000 });

  it("gives each group its own join edge, with its priority only when it has one, a level deeper", () => {
    const walked = walk(
      grouped()
        .onGroup([LegalAgent], { priority: 1 }, toAgent(FullReviewAgent))
        .onGroup([AuditorAgent], toFinish(QuickRejectWorkflowFinish)),
    );
    const joins = walked.graph.edges.filter((one) => one.kind === EdgeKind.Join);
    expect(joins.map((one) => [one.to, one.join?.group])).toStrictEqual([
      ["full-review-agent", { targets: ["legal-agent"], priority: 1 }],
      ["quick-reject-workflow-finish", { targets: ["auditor-agent"] }],
    ]);
    expect(joins.map((one) => keysOf(one.join ?? {}))).toEqual([
      ["group", "groups", "launch", "quorum", "values"],
      ["group", "groups", "launch", "quorum", "values"],
    ]);
    expect(walked.placements.filter((one) => one.depth === 1).map((one) => one.node)).toEqual([
      "full-review-agent",
      "quick-reject-workflow-finish",
    ]);
    expect(walked.violations).toEqual([]);
    expect(walked.quorumJoins).toHaveLength(1);
  });

  it("names a group that reaches no node, and a join with no group", () => {
    const empty = walk(grouped().onGroup([FastScreenAgent, AuditorAgent], { priority: 3 }, side()));
    expect(empty.violations).toEqual([
      {
        code: "graph.dead-end",
        message:
          "deal-workflow-start: .onGroup([fast-screen-agent, auditor-agent], …) of .joinQuorumGroups(…) leads nowhere — continue it with .to…(…)",
        nodes: ["deal-workflow-start"],
      },
    ]);
    const none = walk(grouped());
    expect(none.violations).toEqual([
      {
        code: "graph.dead-end",
        message:
          "deal-workflow-start: .joinQuorumGroups(…) has no .onGroup(…) — continue each group with .onGroup([targets], subPath)",
        nodes: ["deal-workflow-start"],
      },
    ]);
  });
});

describe("the parts of the walk on their own", () => {
  const items = listOf(OfferDraftDto);
  const write = (shape: unknown) => ({ shape, isCase: false }) as never;

  it("runs a per-item launch over the last list the step before gave", () => {
    expect(itemsOf([])).toBeUndefined();
    expect(itemsOf([write(OfferDraftDto)])).toBeUndefined();
    expect(itemsOf([write(optional(OfferDraftDto))])).toBeUndefined();
    expect(itemsOf([write(items)])).toBe(items);
    expect(itemsOf([write(items), write(OfferDraftDto)])).toBeUndefined();
    expect(itemsOf([write(OfferDraftDto), write(items)])).toBe(items);
  });

  it("finds the router branch of an .inParallel, and none in any other step", () => {
    const chooser = { target: KitRouter, targetKind: "router", skip: [], chooses: [] } as never;
    const plain = { target: LegalAgent, targetKind: "agent", skip: [] } as never;
    expect(chooserOf({ kind: StepKind.InParallel, branches: [plain, chooser] } as never)).toBe(
      chooser,
    );
    expect(chooserOf({ kind: StepKind.InParallel, branches: [plain] } as never)).toBeUndefined();
    expect(chooserOf({ kind: StepKind.ForEachItem, branch: chooser } as never)).toBeUndefined();
  });

  it("takes a join with .joinQuorumGroups for the one that continues in groups", () => {
    const join = (quorum?: unknown): Step =>
      ({ kind: StepKind.Join, onError: [], quorum }) as never;
    expect(isGroupsJoin(join({ kind: QuorumKind.Groups, groups: [] }))).toBe(true);
    expect(isGroupsJoin(join({ kind: QuorumKind.Count, min: 1 }))).toBe(false);
    expect(isGroupsJoin(join())).toBe(false);
    expect(
      isGroupsJoin({ kind: StepKind.InParallel, quorum: { kind: QuorumKind.Groups } } as never),
    ).toBe(false);
  });

  type Recorder = Parameters<typeof walkJoin>[0];
  const recorder = (): Recorder =>
    asFixture<Recorder>({
      violations: [],
      joinErrorHandlers: [],
      quorumJoins: [],
      table: { node: () => undefined },
    });
  const cursorOf = (more: object) =>
    ({ writes: [], entry: EdgeKind.Next, depth: 0, path: { kind: "side" }, ...more }) as never;
  const launch = { launcher: "l", branches: [], listed: [] } as never;
  const joinStep = {
    kind: StepKind.Join,
    onError: [{ error: StepError, path: { steps: [] } }],
    quorum: { kind: QuorumKind.Groups, groups: [] },
  } as never;

  it("walks no join from a cursor with no node or no launch", () => {
    for (const cursor of [
      cursorOf({ current: undefined, launch }),
      cursorOf({ current: "node", launch: undefined }),
    ]) {
      const walker = recorder();
      expect(walkJoin(walker, joinStep, cursor, () => false)).toBe(cursor);
      expect(walker.violations).toEqual([]);
      expect(walker.joinErrorHandlers).toEqual([]);
      expect(walker.quorumJoins).toEqual([]);
    }
  });

  it("walks no groups from a cursor with no node or no launch", () => {
    for (const cursor of [
      cursorOf({ current: undefined, launch }),
      cursorOf({ current: "node", launch: undefined }),
    ]) {
      const walker = recorder();
      expect(
        walkGroups(walker, { kind: QuorumKind.Groups, groups: [] } as never, cursor, () => false),
      ).toBe(cursor);
      expect(walker.violations).toEqual([]);
    }
  });
});
