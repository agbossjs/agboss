import { ConfigError } from "../../../src/core/error-families/config-errors.js";
import { describe, expect, it } from "vitest";
import { analyseWorkflow, checkWorkflow } from "../../../src/flow/analyse/analyse.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { ChangesRequestedDto, DraftApprovedDto, OfferDraftDto } from "../fixtures/dtos.js";
import {
  DraftKitAgent,
  DraftKitWorkflowFinish,
  EditKitAgent,
  KitRouter,
  KitWorkflowStart,
  PolishKitAgent,
  ReviewKitAgent,
  SecondKitWorkflowStart,
  SendKitAction,
  TakeApprovalKitAction,
  TakeChangesKitAction,
  SentKitWorkflowFinish,
} from "../fixtures/kit.fixture.js";
import { onAgent, onStart, toAgent, toAction } from "../fixtures/paths.js";
import { inline, Ttl } from "../../../src/index.js";
import { days } from "../../../src/units/index.js";

/** The graph rules that stay (#272 AC11, AC14): all at once, before any model call. */

const codesOf = (workflow: abstract new () => unknown): readonly string[] =>
  checkWorkflow(workflow).errors.map((found) => found.code);

const reviewPaths = (editor: typeof EditKitAgent | typeof PolishKitAgent) => [
  onStart(KitWorkflowStart).toAgent(DraftKitAgent).toAgent(ReviewKitAgent),
  onAgent(ReviewKitAgent).toOneOf([
    toAction(TakeChangesKitAction).toAgent(editor).toAgent(ReviewKitAgent),
    toAction(TakeApprovalKitAction).toAction(SendKitAction).toFinish(SentKitWorkflowFinish),
  ]),
];

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "bounded-loop-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: reviewPaths(EditKitAgent),
})
class BoundedLoopWorkflow {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "unbounded-loop-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: reviewPaths(PolishKitAgent),
})
class UnboundedLoopWorkflow {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "two-entry-cycle-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(KitWorkflowStart).toAgent(DraftKitAgent).toAgent(ReviewKitAgent),
    onStart(SecondKitWorkflowStart).toAgent(EditKitAgent),
    onAgent(ReviewKitAgent).toOneOf([
      toAction(TakeChangesKitAction).toAgent(EditKitAgent),
      toAction(TakeApprovalKitAction).toAction(SendKitAction).toFinish(SentKitWorkflowFinish),
    ]),
    onAgent(EditKitAgent).toAgent(ReviewKitAgent),
  ],
})
class TwoEntryCycleWorkflow {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "broken-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(KitWorkflowStart).toAgent(DraftKitAgent).toAgent(ReviewKitAgent),
    onAgent(ReviewKitAgent).toOneOf([
      toAction(TakeChangesKitAction).toAgent(PolishKitAgent).toAgent(ReviewKitAgent),
      toAction(TakeApprovalKitAction).toAction(SendKitAction),
    ]),
    onAgent(EditKitAgent).toFinish(DraftKitWorkflowFinish).toFinish(DraftKitWorkflowFinish),
  ],
})
class BrokenWorkflow {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "startless-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onAgent(DraftKitAgent).toFinish(DraftKitWorkflowFinish)],
})
class StartlessWorkflow {}

class UndecoratedAgent {
  readonly note = "no decorator";
}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "wrong-kinds-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(KitWorkflowStart).toAgent(KitRouter),
    onStart(SecondKitWorkflowStart).toAgent(UndecoratedAgent),
  ],
})
class WrongKindsWorkflow {}

@Agent({
  name: "draft-kit-agent",
  description: "A second class under a taken name",
  prompt: inline("Draft it."),
  model: "moonshotai/kimi-k2.6",
  input: {
    draft: OfferDraftDto,
  },
  output: OfferDraftDto,
})
class SameNameAgent {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "same-name-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(KitWorkflowStart).toAgent(DraftKitAgent).toAgent(SameNameAgent)],
})
class SameNameWorkflow {}

describe("AC11: assembly reports all errors at once, before any model call", () => {
  it("throws one ConfigError.GraphRules listing every violation", () => {
    const { errors } = checkWorkflow(BrokenWorkflow);

    expect(() => analyseWorkflow(BrokenWorkflow)).toThrow(ConfigError.GraphRules);
    expect(() => analyseWorkflow(BrokenWorkflow)).toThrow(
      `The workflow's flow breaks ${String(errors.length)} rule(s)`,
    );
    expect(new Set(codesOf(BrokenWorkflow))).toEqual(
      new Set([
        "graph.cycle-without-max-visits",
        "graph.dead-end",
        "graph.next-after-workflow-finish",
        "graph.unreachable-node",
      ]),
    );
  });

  it("names the unreachable node, the dead end and the step after a finish", () => {
    const messages = checkWorkflow(BrokenWorkflow).errors.map((found) => found.message);

    expect(messages).toEqual(
      expect.arrayContaining([
        "broken-workflow: edit-kit-agent is not reachable from any workflow start — lead a path to it, or remove it from the flow",
        "broken-workflow: the path stops at send-kit-action — continue it with .to…(…), or end it with .toFinish(…); every path ends in a finish or at a shared node",
        "broken-workflow: draft-kit-workflow-finish is a finish — nothing follows .toFinish(…) or .onRoute(toFinish(…)) of a finish",
      ]),
    );
  });

  it("a cycle without maxVisits on any of its nodes fails", () => {
    expect(checkWorkflow(UnboundedLoopWorkflow).errors).toEqual([
      expect.objectContaining({
        code: "graph.cycle-without-max-visits",
        message:
          "unbounded-loop-workflow: the cycle through polish-kit-agent, review-kit-agent, take-changes-kit-action has no maxVisits — set maxVisits on one of its agents or routers",
        nodes: ["polish-kit-agent", "review-kit-agent", "take-changes-kit-action"],
      }),
    ]);
  });

  it("a cycle with maxVisits on one of its agents passes", () => {
    expect(codesOf(BoundedLoopWorkflow)).toEqual([]);
  });

  it("a cycle entered at two different nodes passes", () => {
    expect(codesOf(TwoEntryCycleWorkflow)).toEqual([]);
  });

  it("a flow without a workflow start fails", () => {
    expect(codesOf(StartlessWorkflow)).toEqual(["graph.no-workflow-start"]);
  });

  it("a class of another kind, or without a decorator, is not a node", () => {
    const messages = checkWorkflow(WrongKindsWorkflow).errors.map((found) => found.message);

    expect(messages).toEqual(
      expect.arrayContaining([
        "wrong-kinds-workflow: toAgent(KitRouter): kit-router is a router, not an agent — use toRouter(KitRouter)",
        "wrong-kinds-workflow: toAgent(UndecoratedAgent): UndecoratedAgent has no @WorkflowStart / @Agent / @Action / @Router / @WorkflowFinish / @Workflow decorator — decorate it",
      ]),
    );
  });

  it("two classes under one name fail", () => {
    expect(checkWorkflow(SameNameWorkflow).errors).toContainEqual(
      expect.objectContaining({
        code: "graph.duplicate-node-name",
        message:
          'same-name-workflow: DraftKitAgent and SameNameAgent are both named "draft-kit-agent" — a name is unique in the application (it keys records and checkpoints); rename one',
      }),
    );
  });

  it("a class without @Workflow is not a workflow", () => {
    expect(checkWorkflow(DraftKitAgent)).toEqual({
      errors: [
        expect.objectContaining({
          code: "graph.not-a-node",
          message:
            "DraftKitAgent has no @Workflow decorator — decorate it with @Workflow({ name, version, flow })",
        }),
      ],
      warnings: [],
    });
    expect(() => analyseWorkflow(DraftKitAgent)).toThrow(ConfigError.GraphRules);
  });
});

describe("#1457 the nodes each graph rule names", () => {
  it("what each broken workflow reports, and the nodes it names", () => {
    const named = [
      BrokenWorkflow,
      UnboundedLoopWorkflow,
      StartlessWorkflow,
      WrongKindsWorkflow,
      SameNameWorkflow,
    ].map((workflow) => checkWorkflow(workflow).errors.map(({ code, nodes }) => ({ code, nodes })));

    expect(named).toMatchInlineSnapshot(`
      [
        [
          {
            "code": "graph.cycle-without-max-visits",
            "nodes": [
              "polish-kit-agent",
              "review-kit-agent",
              "take-changes-kit-action",
            ],
          },
          {
            "code": "graph.dead-end",
            "nodes": [
              "send-kit-action",
            ],
          },
          {
            "code": "graph.next-after-workflow-finish",
            "nodes": [
              "draft-kit-workflow-finish",
            ],
          },
          {
            "code": "graph.unreachable-node",
            "nodes": [
              "draft-kit-workflow-finish",
            ],
          },
          {
            "code": "graph.unreachable-node",
            "nodes": [
              "edit-kit-agent",
            ],
          },
        ],
        [
          {
            "code": "graph.cycle-without-max-visits",
            "nodes": [
              "polish-kit-agent",
              "review-kit-agent",
              "take-changes-kit-action",
            ],
          },
        ],
        [
          {
            "code": "graph.no-workflow-start",
            "nodes": [],
          },
        ],
        [
          {
            "code": "graph.dead-end",
            "nodes": [
              "kit-workflow-start",
            ],
          },
          {
            "code": "graph.dead-end",
            "nodes": [
              "second-kit-workflow-start",
            ],
          },
          {
            "code": "graph.not-a-node",
            "nodes": [],
          },
          {
            "code": "graph.wrong-kind",
            "nodes": [
              "kit-router",
            ],
          },
        ],
        [
          {
            "code": "flow.shared-node-inline",
            "nodes": [
              "draft-kit-agent",
            ],
          },
          {
            "code": "flow.unused-output",
            "nodes": [
              "draft-kit-agent",
            ],
          },
          {
            "code": "graph.cycle-without-max-visits",
            "nodes": [
              "draft-kit-agent",
            ],
          },
          {
            "code": "graph.duplicate-node-name",
            "nodes": [
              "draft-kit-agent",
            ],
          },
        ],
      ]
    `);
  });
});
