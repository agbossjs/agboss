/**
 * #1621 — a fork at a step that reads the versions of a value (`historyOf`), and a model override of the components that are
 * no agent: a router and a judge.
 */
import { beforeEach, describe, expect } from "vitest";
import { replyWith, routeTo, testWith, type AnswerTurn } from "../../../src/testing/index.js";
import { Application } from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { hours, usd } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import {
  ChatWorkflow,
  IntakeWorkflowStart,
  MainRouter,
  ScoutAgent,
} from "../../flow/fixtures/chat.fixture.js";
import { LocalModelProvider } from "../../models/providers.fixture.js";
import { OfferDraftDto, OpeningsDto } from "../../flow/fixtures/dtos.js";
import {
  DraftEditorAgent,
  FirstDraftAgent,
  HistoryOfferWorkflow,
  HistoryOfferWorkflowStart,
  resetReviews,
  reviews,
} from "../../flow/fixtures/history.fixture.js";
import { execute } from "../../helpers/flow.js";
import {
  PromiseAgent,
  PromiseDesk,
  PromiseStart,
} from "../../judges/fixtures/code-judges.workflow.js";
import { Grounded, MODEL_PROVIDERS } from "../../judges/fixtures/judged.workflow.js";

const KEPT = {
  version: "1.0.0",
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
} as const;

@Application({
  ...KEPT,
  name: "fork-versions-application",
  modelProvider: TestModelProvider,
  workflows: [HistoryOfferWorkflow],
})
class ForkVersionsApplication {}

@Application({
  ...KEPT,
  name: "fork-router-application",
  modelProvider: TestModelProvider,
  workflows: [ChatWorkflow],
})
class ForkRouterApplication {}

@Application({
  ...KEPT,
  name: "fork-judge-application",
  modelProvider: LocalModelProvider,
  providers: MODEL_PROVIDERS,
  workflows: [PromiseDesk],
})
class ForkJudgeApplication {}

const history = testWith(ForkVersionsApplication);
const chat = testWith(ForkRouterApplication);
const desk = testWith(ForkJudgeApplication);
const draft = (text: string): AnswerTurn<OfferDraftDto, false> =>
  replyWith(OfferDraftDto, { text });

/** A decision is in the spend only when it cost something. */
const COST = { cost: usd(0.001) };

beforeEach(resetReviews);

describe("#1621 AC1: a step that reads the versions of a value", () => {
  history(
    "reads in the fork the current one and the two before it, as it did in the source",
    async ({ app, mockModel }) => {
      mockModel(FirstDraftAgent).thenReturn(draft("v1"));
      const editor = mockModel(DraftEditorAgent).thenReturn(draft("v2"), draft("v3"), draft("v4"));
      const source = await execute(app, HistoryOfferWorkflowStart, { candidates: "ann" });
      const atFourth = reviews[3];
      resetReviews();
      const asked = editor.requests.length;

      const forked = await app.fork({
        executionId: source.executionId,
        fromStep: "review-draft-action:4",
      });

      expect(atFourth).toMatchObject({
        draft: { previous: [{ text: "v2" }, { text: "v3" }], current: { text: "v4" } },
      });
      expect(reviews).toEqual([atFourth]);
      expect(forked.output).toEqual(source.output);
      expect(editor.requests).toHaveLength(asked);
    },
  );
});

describe("#1621 AC2: a model override of a component that is no agent", () => {
  chat("a router decides with it", async ({ app, mockModel }) => {
    mockModel(MainRouter).thenReturn(routeTo(ScoutAgent, COST), routeTo(ScoutAgent, COST));
    mockModel(ScoutAgent).thenReturn(
      replyWith(OpeningsDto, { openings: "a" }),
      replyWith(OpeningsDto, { openings: "b" }),
    );
    const source = await execute(app, IntakeWorkflowStart, { text: "jobs?" });

    const forked = await app.fork({
      executionId: source.executionId,
      fromStep: "main-router",
      overrides: { models: { "main-router": "test/other-router" } },
    });

    expect(forked.spend.trace.map(({ caller, model }) => [caller, model])).toContainEqual([
      "router:main-router",
      "test/other-router",
    ]);
  });

  desk("a judge decides with it, and its agent keeps its own", async ({ app, mockModel }) => {
    mockModel(PromiseAgent).thenReturn(replyWith("one"), replyWith("two"));
    mockModel(Grounded).thenReturn(replyWith("PASS"), replyWith("PASS"));
    const source = await execute(app, PromiseStart, { text: "write" });

    const forked = await app.fork({
      executionId: source.executionId,
      fromStep: "promise-agent",
      overrides: { models: { grounded: "local/other-judge" } },
    });

    expect(new Set(forked.spend.trace.map(({ model }) => model))).toEqual(
      new Set(["local/llama", "local/other-judge"]),
    );
  });
});
