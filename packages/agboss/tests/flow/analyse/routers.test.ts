import { describe, expect, it } from "vitest";
import { checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { DecidedBy, Router } from "../../../src/flow/decorators/router.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { OfferDraftDto } from "../fixtures/dtos.js";
import {
  DraftKitAgent,
  DraftKitWorkflowFinish,
  EditKitAgent,
  KitRouter,
  KitWorkflowStart,
  SecondKitWorkflowStart,
  SentKitWorkflowFinish,
} from "../fixtures/kit.fixture.js";
import { CreditWorkflow } from "../fixtures/credit.fixture.js";
import { inline, Ttl } from "../../../src/index.js";
import { onRouter, onStart, toAgent, toFinish } from "../fixtures/paths.js";
import { TopicsWorkflow } from "../fixtures/topics.fixture.js";
import { TestDecisionsModelProvider } from "../../../src/testing/test-model-provider.js";
import { seconds, days } from "../../../src/units/index.js";

/** Router rules (#272 AC6, #270, #280): routes as sets, input, model. */

const entry = () => onStart(SecondKitWorkflowStart).toRouter(KitRouter);
const editAgain = () => toAgent(EditKitAgent).toRouter(KitRouter);

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "reordered-routes-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    entry(),
    onRouter(KitRouter).onRoute(toFinish(DraftKitWorkflowFinish)).onRoute(editAgain()),
  ],
})
class ReorderedRoutesWorkflow {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "mismatched-routes-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    entry(),
    onRouter(KitRouter).onRoute(editAgain()).onRoute(toFinish(SentKitWorkflowFinish)),
  ],
})
class MismatchedRoutesWorkflow {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "duplicate-route-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    entry(),
    onRouter(KitRouter)
      .onRoute(toFinish(DraftKitWorkflowFinish))
      .onRoute(toFinish(DraftKitWorkflowFinish))
      .onRoute(editAgain()),
  ],
})
class DuplicateRouteWorkflow {}

@Router({
  name: "blind-router",
  description: "Reads nothing, has no model",
  decidedBy: DecidedBy.Model,
  input: {},
  routes: [
    { target: DraftKitWorkflowFinish, prompt: "Stop and send the answer: always" },
    { target: DraftKitWorkflowFinish, prompt: "Stop and send the answer: again" },
  ],
})
class BlindRouter {}

const blindPaths = [
  onStart(SecondKitWorkflowStart).toRouter(BlindRouter).onRoute(toFinish(DraftKitWorkflowFinish)),
];

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "blind-router-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: blindPaths,
})
class BlindRouterWorkflow {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "choose-after-agent-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(KitWorkflowStart).toAgent(DraftKitAgent).onRoute(toFinish(DraftKitWorkflowFinish)),
  ],
})
class ChooseAfterAgentWorkflow {}

const errorsOf = (workflow: abstract new () => unknown) =>
  checkWorkflow(workflow).errors.map(({ code, message, nodes }) => ({ code, message, nodes }));

describe("AC6: routes mismatch as sets", () => {
  it("the flow's routes in another order than @Router({ routes }) pass", () => {
    expect(errorsOf(ReorderedRoutesWorkflow)).toEqual([]);
  });

  it("different targets fail, naming the missing and the extra ones", () => {
    expect(errorsOf(MismatchedRoutesWorkflow)).toContainEqual({
      code: "router.routes-mismatch",
      nodes: ["kit-router"],
      message:
        "mismatched-routes-workflow: kit-router: the flow's routes and @Router({ routes }) differ — not in @Router({ routes }): sent-kit-workflow-finish; missing in .onRoute(…): draft-kit-workflow-finish",
    });
  });

  it("a target listed twice in the flow fails", () => {
    expect(errorsOf(DuplicateRouteWorkflow)).toEqual([
      {
        code: "router.duplicate-route",
        nodes: ["kit-router"],
        message:
          "duplicate-route-workflow: kit-router: draft-kit-workflow-finish is listed twice in .onRoute(…) — list each target once",
      },
    ]);
  });
});

describe("AC11: router assembly rules — input and model (#270, #280)", () => {
  it("an empty input and a target listed twice in routes fail", () => {
    expect(errorsOf(BlindRouterWorkflow)).toEqual([
      {
        code: "router.duplicate-route",
        nodes: ["blind-router"],
        message:
          "blind-router-workflow: blind-router: @Router({ routes }) lists draft-kit-workflow-finish twice — list each target once",
      },
      {
        code: "router.empty-input",
        nodes: ["blind-router"],
        message:
          "blind-router-workflow: blind-router has an empty input — declare what it chooses by: input: { message: XDto }",
      },
    ]);
  });

  it(".onRoute(…) only follows a router", () => {
    expect(errorsOf(ChooseAfterAgentWorkflow)).toContainEqual({
      code: "graph.choose-from-non-router",
      nodes: ["draft-kit-agent"],
      message:
        "choose-after-agent-workflow: draft-kit-agent is not a router — .onRoute(…) follows .toRouter(…) or onRouter(…)",
    });
  });
});

@Router({
  name: "blind-code-router",
  description: "Reads nothing",
  decidedBy: DecidedBy.Code,
  input: {},
  routes: [DraftKitWorkflowFinish],
})
class BlindCodeRouter {
  route(): typeof DraftKitWorkflowFinish {
    return DraftKitWorkflowFinish;
  }
}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "blind-code-router-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(SecondKitWorkflowStart)
      .toRouter(BlindCodeRouter)
      .onRoute(toFinish(DraftKitWorkflowFinish)),
  ],
})
class BlindCodeRouterWorkflow {}

@Router({
  name: "promptless-router",
  description: "A route without a prompt",
  decidedBy: DecidedBy.Model,
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("Pick one."),
  input: { draft: OfferDraftDto },
  routes: [{ target: DraftKitWorkflowFinish, prompt: " " }],
})
class PromptlessRouter {}

@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "promptless-router-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(SecondKitWorkflowStart)
      .toRouter(PromptlessRouter)
      .onRoute(toFinish(DraftKitWorkflowFinish)),
  ],
})
class PromptlessRouterWorkflow {}

describe("#280: router rules for both kinds", () => {
  it("AC1: the credit flow — a code router inside a model router's route — passes", () => {
    expect(errorsOf(CreditWorkflow)).toEqual([]);
  });

  it("AC15: a code router needs a non-empty input too, and no model", () => {
    expect(errorsOf(BlindCodeRouterWorkflow)).toEqual([
      {
        code: "router.empty-input",
        nodes: ["blind-code-router"],
        message:
          "blind-code-router-workflow: blind-code-router has an empty input — declare what it chooses by: input: { message: XDto }",
      },
    ]);
  });

  it("a code router with flat routes, one .onRoute(…) each, passes", () => {
    expect(errorsOf(TopicsWorkflow)).toEqual([]);
  });

  it("a model router's route without a prompt fails: the model decides each route by its prompt", () => {
    expect(errorsOf(PromptlessRouterWorkflow)).toEqual([
      {
        code: "router.no-prompt",
        nodes: ["promptless-router"],
        message:
          "promptless-router-workflow: promptless-router: the routes to draft-kit-workflow-finish have no prompt — the model decides each by its prompt; write one",
      },
    ]);
  });
});

@Router({
  name: "abc-router",
  description: "Three routes",
  decidedBy: DecidedBy.Model,
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("Pick one."),
  input: { draft: OfferDraftDto },
  routes: [
    { target: DraftKitWorkflowFinish, prompt: "Stop and send the answer: draft" },
    { target: SentKitWorkflowFinish, prompt: "Stop and send the answer: sent" },
    { target: EditKitAgent, prompt: "Edit it" },
  ],
})
class AbcRouter {}

@Router({
  name: "one-route-router",
  description: "One route",
  decidedBy: DecidedBy.Model,
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("Pick one."),
  input: { draft: OfferDraftDto },
  routes: [{ target: DraftKitWorkflowFinish, prompt: "Stop and send the answer: draft" }],
})
class OneRouteRouter {}

class PlainTarget {
  readonly note = "no decorator";
}

@Router({
  name: "plain-target-router",
  description: "Two routes without a prompt, one to a class that is no component",
  decidedBy: DecidedBy.Model,
  model: "typesafe/jev-1.13",
  modelProvider: TestDecisionsModelProvider,
  prompt: inline("Pick one."),
  input: { draft: OfferDraftDto },
  routes: [
    { target: DraftKitWorkflowFinish, prompt: "" },
    { target: PlainTarget, prompt: undefined as never },
  ],
})
class PlainTargetRouter {}

const routed = (router: abstract new () => unknown, name: string, ...routes: unknown[]) => {
  @Workflow({
    defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
    name,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: [
      (routes as never[]).reduce(
        (path: ReturnType<typeof entry>, route) => path.onRoute(route),
        onStart(SecondKitWorkflowStart).toRouter(router as never),
      ),
    ],
  })
  class RoutedWorkflow {}
  return checkWorkflow(RoutedWorkflow)
    .errors.filter(({ code }) => code.startsWith("router."))
    .map(({ code, message, nodes }) => ({
      code,
      nodes,
      message: message.replace(`${name}: `, ""),
    }));
};

describe("#1457 the routes of the flow against those of the router, one side at a time", () => {
  it("a route the flow lists and the router does not declare, alone, is named sorted", () => {
    expect(
      routed(
        OneRouteRouter,
        "extra-routes-workflow",
        toFinish(SentKitWorkflowFinish),
        toFinish(DraftKitWorkflowFinish),
        toAgent(EditKitAgent),
      ),
    ).toEqual([
      {
        code: "router.routes-mismatch",
        nodes: ["one-route-router"],
        message:
          "one-route-router: the flow's routes and @Router({ routes }) differ — not in @Router({ routes }): edit-kit-agent, sent-kit-workflow-finish",
      },
    ]);
  });

  it("a route the router declares and the flow lacks, alone, is named sorted", () => {
    expect(routed(AbcRouter, "short-routes-workflow", toFinish(DraftKitWorkflowFinish))).toEqual([
      {
        code: "router.routes-mismatch",
        nodes: ["abc-router"],
        message:
          "abc-router: the flow's routes and @Router({ routes }) differ — missing in .onRoute(…): edit-kit-agent, sent-kit-workflow-finish",
      },
    ]);
  });

  it("targets listed twice are named in order of name, each once", () => {
    const found = routed(
      AbcRouter,
      "twice-routes-workflow",
      toFinish(SentKitWorkflowFinish),
      toFinish(DraftKitWorkflowFinish),
      toFinish(SentKitWorkflowFinish),
      toFinish(DraftKitWorkflowFinish),
      toAgent(EditKitAgent),
    );

    expect(found.map(({ message }) => message)).toEqual([
      "abc-router: draft-kit-workflow-finish is listed twice in .onRoute(…) — list each target once",
      "abc-router: sent-kit-workflow-finish is listed twice in .onRoute(…) — list each target once",
    ]);
    expect(found.map(({ nodes }) => nodes)).toEqual([["abc-router"], ["abc-router"]]);
  });

  it("routes without a prompt are all named, a class that is no component by its class name", () => {
    const found = routed(
      PlainTargetRouter,
      "promptless-routes-workflow",
      toFinish(DraftKitWorkflowFinish),
    ).filter(({ code }) => code === "router.no-prompt");

    expect(found).toEqual([
      {
        code: "router.no-prompt",
        nodes: ["plain-target-router"],
        message:
          "plain-target-router: the routes to draft-kit-workflow-finish, PlainTarget have no prompt — the model decides each by its prompt; write one",
      },
    ]);
  });
});
