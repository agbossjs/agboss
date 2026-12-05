/**
 * #863, decision 142: the seam in the runtime — where the step replay is asked and where it is not. An `@Agent` and a model
 * `@Router` are; a start, a finish, an action, a code router are not. A loop's visits, a quorum's branches and a model router's
 * launch each have an entry of their own; a step that threw is never recorded; and a run with no hook is the run it always was.
 */
import { beforeEach, describe, expect } from "vitest";
import { usd } from "../../../src/units/index.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import {
  callTool,
  decideWith,
  replyWith,
  testWith,
  TestConcurrency,
} from "../../../src/testing/index.js";
import { execute } from "../../helpers/flow.js";
import type { ReplayEntry } from "../../../src/eval/replay/entry.js";
import type { ReplayLast } from "../../../src/eval/replay/last.js";
import { replayManifestOf } from "../../../src/eval/replay/manifest.js";
import type { EvalReplay, ReplayStore } from "../../../src/eval/replay/session.js";
import {
  stepReplayConfigurableOf,
  type StepReplayAsk,
} from "../../../src/eval/replay/step-replay.js";
import {
  CustomerReplyDto,
  OrderStatusDto,
  LoyaltyOfferDto,
} from "../../flow/fixtures/data-dtos.js";
import {
  AnswerAgent,
  HelpDeskRouter,
  HelpDeskWorkflowStart,
  LoyaltyOfferAgent,
  OrderLookupAgent,
  RefundPolicyAgent,
} from "../../flow/fixtures/launch.fixture.js";
import { RefundPolicyDto } from "../../flow/fixtures/launch-dtos.js";
import { CritiqueDto, PlanDto } from "../../flow/fixtures/review-dtos.js";
import { HelpDeskApplication } from "../../flow/runtime/fixtures/launch.applications.js";
import {
  LoopCriticAgent,
  LoopPlannerAgent,
  PlanLoopApplication,
  PlanLoopWorkflowStart,
} from "../../flow/runtime/fixtures/launch-runs.workflow.js";
import { ScoreDto, ScoreReviewDto } from "../../flow/fixtures/quorum-dtos.js";
import {
  HirePanelAgent,
  PanelWorkflowStart,
  PanelSummaryAgent,
  resetPanel,
  RisksPanelAgent,
  SkillsPanelAgent,
  WaitTool,
} from "../../flow/fixtures/quorum-runtime-parts.js";
import {
  DealPanelApplication,
  QuickPanelApplication,
} from "../../flow/fixtures/quorum-runtime.fixture.js";
import {
  DealCritiqueDto,
  DueDiligenceReportDto,
  FastScreenDto,
  LegalReviewDto,
} from "../../flow/fixtures/quorum-dtos.js";
import {
  CriticPanelAgent,
  DealPanelWorkflowStart,
  DealReportPanelAgent,
  FastPanelAgent,
  LegalPanelAgent,
} from "../../flow/fixtures/quorum-runtime-parts.js";
import { seconds } from "../../../src/units/index.js";
import {
  CompanyPickerAgent,
  CompanyReviewApplication,
  CompanyReviewerAgent,
  JobOfferWorkflowStart,
} from "../../flow/fixtures/children.fixture.js";
import { CompanyRejectedDto } from "../../flow/fixtures/child-dtos.js";
import { CompanyDto } from "../../flow/fixtures/data-dtos.js";
import {
  ChargeResultDto,
  CreditApprovalDto,
  CreditOrderDto,
} from "../../flow/fixtures/credit-dtos.js";
import {
  CreditApplication,
  CreditWorkflowStart,
  DeskRouter,
  OrderIntakeAgent,
} from "../../flow/fixtures/credit.fixture.js";
import { routeTo } from "../../../src/testing/index.js";
import { untilWaiting } from "../../flow/fixtures/quorum-runtime-parts.js";

const REAL = { concurrency: TestConcurrency.Real };
const desk = testWith(HelpDeskApplication);
const loop = testWith(PlanLoopApplication, REAL);
const quick = testWith(QuickPanelApplication, REAL);
const deal = testWith(DealPanelApplication, REAL);
const credit = testWith(CreditApplication);
const children = testWith(CompanyReviewApplication);

class MemoryStore implements ReplayStore {
  readonly files = new Map<string, unknown>();
  read(file: string): unknown {
    return this.files.get(file);
  }
  write(file: string, entry: ReplayEntry | ReplayLast): void {
    this.files.set(file, JSON.parse(JSON.stringify(entry)) as unknown);
  }
  entries(): ReplayEntry[] {
    return [...this.files.entries()]
      .filter(([name]) => name.startsWith("replay-step-"))
      .map(([, entry]) => entry as ReplayEntry);
  }
}

const manifest = replayManifestOf({ core: "a".repeat(64) });
const sessionOf = (store: ReplayStore): EvalReplay => ({
  ttlMs: 3_600_000,
  now: () => new Date("2026-12-05T12:00:00.000Z"),
  store,
  caseIdentityOf: () => "c".repeat(64),
  manifestOfNode: () => undefined,
  manifestOfStep: () => manifest,
  manifestOfJudge: () => undefined,
  decisions: [],
});
const optionsOf = (replay: EvalReplay, over: Partial<StepReplayAsk> = {}) => ({
  configurable: stepReplayConfigurableOf({
    replay,
    suite: "s",
    caseName: "c",
    run: 1,
    turn: 0,
    toolEvalMode: undefined,
    readOnlyTools: new Set<string>(),
    ...over,
  }),
});

beforeEach(resetPanel);

describe("a model router and the agents it launches", () => {
  desk(
    "the router's decision and its launched branches are replayed; the code in between is not asked",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      const script = () => {
        mockModel(HelpDeskRouter).thenReturn(decideWith({ "refund-policy-agent": 0.9 }));
        mockModel(OrderLookupAgent).thenReturn(replyWith(OrderStatusDto, { status: "shipped" }));
        mockModel(RefundPolicyAgent).thenReturn(replyWith(RefundPolicyDto, { policy: "30 days" }));
        mockModel(LoyaltyOfferAgent).thenReturn(replyWith(LoyaltyOfferDto, { offer: "10% off" }));
        mockModel(AnswerAgent).thenReturn(
          replyWith(CustomerReplyDto, { text: "Here you go.", holdForReview: false }),
        );
      };
      script();
      const first = sessionOf(store);
      const live = await app.execute(
        HelpDeskWorkflowStart,
        { text: "can I return it?" },
        { includeRecord: true, ...optionsOf(first) },
      );
      const asked = first.decisions.map((one) => one.node);
      expect(asked).toContain("help-desk-router");
      expect(asked).toContain("answer-agent");
      expect(first.decisions.every((one) => one.outcome === "live")).toBe(true);

      const second = sessionOf(store);
      const replayed = await app.execute(
        HelpDeskWorkflowStart,
        { text: "can I return it?" },
        { includeRecord: true, ...optionsOf(second) },
      );

      expect(second.decisions.every((one) => one.outcome === "replayed")).toBe(true);
      expect(second.decisions).toHaveLength(first.decisions.length);
      expect(replayed.path).toEqual(live.path);
      expect(replayed.spend.totalUsd).toBe(0);
      expect(JSON.stringify(replayed.output)).toBe(JSON.stringify(live.output));
      // the router's routes went with its outcome: the same branches ran, none of them asked a model
      expect(mockModel(HelpDeskRouter).requests).toHaveLength(1);
      expect(mockModel(AnswerAgent).requests).toHaveLength(1);
      const kinds = new Set((replayed.record?.steps ?? []).map((step) => step.step.component.kind));
      for (const step of replayed.record?.steps ?? [])
        expect(step.isReplayed === true, step.step.nodeId).toBe(
          step.step.component.kind === ComponentKind.Agent ||
            step.step.component.kind === ComponentKind.Router,
        );
      expect(kinds.has(ComponentKind.Router)).toBe(true);
    },
  );
});

describe("a loop: each visit has its own entry", () => {
  loop(
    "the planner's visit 1 and visit 2 are two entries, replayed in order",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      mockModel(LoopPlannerAgent).thenReturn(
        replyWith(PlanDto, { outline: "v1" }, { cost: usd(0.25) }),
        replyWith(PlanDto, { outline: "v2" }, { cost: usd(0.25) }),
      );
      mockModel(LoopCriticAgent).thenReturn(
        ...["redo", "thin", "fine", "good"].map((remark) => replyWith(CritiqueDto, { remark })),
      );
      const first = sessionOf(store);
      const live = await execute(app, PlanLoopWorkflowStart, { text: "tea" }, optionsOf(first));
      const planners = store.entries().filter((one) => one.keyParts.node === "loop-planner-agent");
      expect(planners.map((one) => one.keyParts.visitNumber).sort()).toEqual([1, 2]);

      const second = sessionOf(store);
      const replayed = await execute(
        app,
        PlanLoopWorkflowStart,
        { text: "tea" },
        optionsOf(second),
      );

      expect(second.decisions.every((one) => one.outcome === "replayed")).toBe(true);
      expect(
        second.decisions.filter((one) => one.node === "loop-planner-agent").map((one) => one.visit),
      ).toEqual([1, 2]);
      expect(replayed.path).toEqual(live.path);
      expect(JSON.stringify(replayed.output)).toBe(JSON.stringify(live.output));
      expect(mockModel(LoopPlannerAgent).requests).toHaveLength(2);
    },
  );
});

describe("a quorum: its branches are keyed by their group", () => {
  const score = (value: number) => replyWith(ScoreDto, { score: value });

  quick(
    "each counted branch has its entry under the quorum; the cancelled one is no entry",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      const script = () => {
        mockModel(SkillsPanelAgent).thenReturn(score(7));
        mockModel(RisksPanelAgent).thenReturn(score(6));
        mockModel(HirePanelAgent).thenReturn(callTool(WaitTool, { seconds: 60 }));
        mockModel(PanelSummaryAgent).thenReturn(replyWith(ScoreReviewDto, { text: "summed up" }));
      };
      script();
      const first = sessionOf(store);
      await execute(app, PanelWorkflowStart, { name: "Anna" }, optionsOf(first));
      const branches = store.entries().filter((one) => one.keyParts.node !== "panel-summary-agent");
      expect(branches.map((one) => one.keyParts.quorumGroup)).toEqual(["quorum", "quorum"]);
      const summary = store.entries().find((one) => one.keyParts.node === "panel-summary-agent");
      expect(summary?.keyParts.quorumGroup).toBeNull();
      expect(first.decisions.find((one) => one.node === "hire-panel-agent")).toMatchObject({
        outcome: "live",
        reason: "not-recorded",
      });

      const second = sessionOf(store);
      const replayed = await execute(app, PanelWorkflowStart, { name: "Anna" }, optionsOf(second));

      expect(
        second.decisions
          .filter((one) => one.outcome === "replayed")
          .map((one) => one.node)
          .sort(),
      ).toEqual(["panel-summary-agent", "risks-panel-agent", "skills-panel-agent"]);
      expect(JSON.stringify(replayed.output)).toContain("summed up");
      expect(mockModel(SkillsPanelAgent).requests).toHaveLength(1);
      // the quorum was decided by the two replayed answers before the third branch asked its model
      expect(mockModel(HirePanelAgent).requests).toHaveLength(1);
    },
  );
});

describe("quorum groups", () => {
  deal("a branch's key names the groups that list its node", async ({ app, mockModel, clock }) => {
    const store = new MemoryStore();
    mockModel(LegalPanelAgent).thenReturn(
      callTool(WaitTool, { seconds: 10 }),
      replyWith(LegalReviewDto, { risks: "none found" }),
    );
    mockModel(CriticPanelAgent).thenReturn(
      callTool(WaitTool, { seconds: 5 }),
      replyWith(DealCritiqueDto, { objection: "the price" }),
    );
    mockModel(FastPanelAgent).thenReturn(replyWith(FastScreenDto, { rejected: true }));
    mockModel(DealReportPanelAgent).thenReturn(
      replyWith(DueDiligenceReportDto, { text: "the report" }),
    );

    const execution = execute(
      app,
      DealPanelWorkflowStart,
      { name: "Acme" },
      optionsOf(sessionOf(store), { readOnlyTools: new Set(["wait-tool"]) }),
    );
    await untilWaiting(2);
    await clock.advance(seconds(5));
    await clock.advance(seconds(5));
    await execution;

    const groups = new Map(
      store.entries().map((one) => [one.keyParts.node, one.keyParts.quorumGroup]),
    );
    expect(groups.get("legal-panel-agent")).toBe("group:0");
    expect(groups.get("critic-panel-agent")).toBe("group:0,2");
    expect(groups.get("fast-panel-agent")).toBe("group:1");
    expect(groups.get("deal-report-panel-agent")).toBeNull();
  });
});

describe("the nodes the seam does not ask", () => {
  credit(
    "a code router and an action run as they are: only the model router and the agent are asked",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      const script = () => {
        mockModel(DeskRouter).thenReturn(routeTo(OrderIntakeAgent));
        mockModel(OrderIntakeAgent).thenReturn(
          replyWith(CreditOrderDto, { customerId: "c-1", total: 50 }),
        );
      };
      script();
      const session = sessionOf(store);

      const result = await app.execute(
        CreditWorkflowStart,
        { text: "50 dollars of tea" },
        optionsOf(session),
      );

      expect(result.path).toContain("credit-limit-router");
      expect(result.path).toContain("charge-card-action");
      expect(session.decisions.map((one) => one.node)).toEqual([
        "desk-router",
        "order-intake-agent",
      ]);
      expect(store.entries().map((one) => one.keyParts.node)).toEqual([
        "desk-router",
        "order-intake-agent",
      ]);
    },
  );
});

describe("a child workflow", () => {
  children(
    "its own agents replay one by one, apart from its parent's and from another child's",
    async ({ app, mockModel }) => {
      const store = new MemoryStore();
      const rejected = replyWith(CompanyRejectedDto, { reason: "too small" });
      mockModel(CompanyPickerAgent).thenReturn(replyWith(CompanyDto, { name: "Acme" }));
      mockModel(CompanyReviewerAgent).thenReturn(rejected);
      const first = sessionOf(store);
      const live = await app.execute(
        JobOfferWorkflowStart,
        { text: "an offer for Acme" },
        optionsOf(first),
      );
      expect(first.decisions.map((one) => [one.node, one.outcome])).toEqual([
        ["company-picker-agent", "live"],
        ["company-reviewer-agent", "live"],
      ]);

      const second = sessionOf(store);
      const replayed = await app.execute(
        JobOfferWorkflowStart,
        { text: "an offer for Acme" },
        optionsOf(second),
      );

      expect(second.decisions.map((one) => [one.node, one.outcome])).toEqual([
        ["company-picker-agent", "replayed"],
        ["company-reviewer-agent", "replayed"],
      ]);
      expect(JSON.stringify(replayed.output)).toBe(JSON.stringify(live.output));
      expect(mockModel(CompanyReviewerAgent).requests).toHaveLength(1);
    },
  );
});
