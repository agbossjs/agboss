/**
 * #1457 (shard `flow-bounds`, S5): the timeout rules of user code and the depth rule on hand-built contexts — each message, each
 * node a violation names, the code routers and arbiters, and the order of the deepest node.
 */
import { describe, expect, it } from "vitest";
import {
  actionTimeoutRules,
  timeoutProblemOf,
  timeoutRequiredMessage,
} from "../../../src/flow/analyse/rules/action-timeout.js";
import { depthRules, DEFAULT_MAX_PATH_DEPTH } from "../../../src/flow/analyse/rules/depth.js";
import { Arbiter, Arbitrate } from "../../../src/flow/decorators/arbiter.js";
import { DecidedBy } from "../../../src/flow/decorators/router.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { EdgeKind, type FlowNode } from "../../../src/flow/analyse/flow-graph.js";
import { mostRunning } from "../../../src/flow/analyse/most-steps.js";
import { ownBoundsOf, type VisitBound } from "../../../src/flow/analyse/worst-bounds.js";
import { worstCasesOf, type Limits } from "../../../src/flow/analyse/worst-case.js";
import { declarationOf } from "../../../src/flow/decorators/declaration.js";
import { declaredExecutionLimitsOf } from "../../../src/flow/decorators/workflow.js";
import { CompanyReviewWorkflow } from "../../flow/fixtures/children.fixture.js";
import type { Class } from "../../../src/components/injection.js";
import { MAX_TIMEOUT } from "../../../src/units/timer-limits.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { branch, edge, graphOf, join, named, node } from "./graph-fixture.js";

describe("the problem of a timeout, as text", () => {
  it("what is no number is no duration, and the message shows what it is", () => {
    expect(timeoutProblemOf("timeout", "5")).toBe(
      "timeout is 5, not a duration — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("timeout", Number.NaN)).toBe(
      "timeout is NaN, not a duration — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("timeout", undefined)).toBe(
      "timeout is undefined, not a duration — give it with units: seconds(30)",
    );
  });

  it("zero and below are not above 0; the largest is 24 hours; a duration in between is none", () => {
    expect(timeoutProblemOf("timeout", 0)).toBe(
      "timeout is 0 ms, not above 0 — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("timeout", -5)).toBe(
      "timeout is -5 ms, not above 0 — give it with units: seconds(30)",
    );
    expect(timeoutProblemOf("timeout", 1)).toBeUndefined();
    expect(timeoutProblemOf("timeout", MAX_TIMEOUT)).toBeUndefined();
    expect(timeoutProblemOf("timeout", MAX_TIMEOUT + 1)).toContain("above its largest");
    expect(timeoutProblemOf("timeout", Number.POSITIVE_INFINITY)).toContain("Infinity");
  });

  it("a missing timeout names the component, what it is and both places of the cascade", () => {
    expect(timeoutRequiredMessage("pay", "@Action", "set its own timeout, or ")).toBe(
      "pay (@Action) has no timeout — set its own timeout, or " +
        "@Workflow({ defaults: { actions: { timeout: seconds(30) } } }) or " +
        "@Application({ defaults: { actions: { timeout: seconds(30) } } }) bounds it, with no built-in default",
    );
  });
});

/** `@Arbitrate` on a target no generated types describe. */
const untypedArbitrate =
  asFixture<(...targets: Class[]) => (value: unknown, context: unknown) => void>(Arbitrate);

class JudgedTarget {
  readonly target = true;
}

@Arbiter({ name: "code-judge" })
class CodeJudge {
  @untypedArbitrate(JudgedTarget)
  fromTarget(): void {
    /* nothing */
  }
}

@Arbiter({ name: "model-judge", criteria: [], model: "typesafe/jev-1.13" } as never)
class ModelJudge {}

@Arbiter({ name: "own-timeout-judge", timeout: 5000 } as never)
class OwnTimeoutJudge {
  @untypedArbitrate(JudgedTarget)
  fromTarget(): void {
    /* nothing */
  }
}

@Arbiter({ name: "bad-timeout-judge", timeout: 0 } as never)
class BadTimeoutJudge {
  @untypedArbitrate(JudgedTarget)
  fromTarget(): void {
    /* nothing */
  }
}

class Plain {
  readonly plain = true;
}

const action = (name: string, timeout?: unknown) => ({
  name,
  declaration: { kind: ComponentKind.Action, options: { name, timeout } },
});
const router = (name: string, decidedBy: DecidedBy, timeout?: unknown) => ({
  name,
  declaration: { kind: ComponentKind.Router, options: { name, decidedBy, timeout } },
});
const context = (
  nodes: readonly { readonly name: string }[],
  more: {
    readonly edges?: readonly unknown[];
    readonly workflow?: Readonly<Record<string, unknown>>;
  } = {},
) =>
  ({
    graph: { nodes: new Map(nodes.map((node) => [node.name, node])), edges: more.edges ?? [] },
    workflow: { name: "wf", ...more.workflow },
  }) as never;
const launching = (arbitratedBy: unknown) => ({ launch: { arbitratedBy } });

describe("the timeouts of user code", () => {
  it("only a router is a code router: another kind with the same option is not user code", () => {
    const agent = {
      name: "imposter",
      declaration: {
        kind: ComponentKind.Agent,
        options: { name: "imposter", decidedBy: DecidedBy.Code },
      },
    };
    expect(actionTimeoutRules(context([agent]))).toEqual([]);
  });

  it("an action with no timeout is required one, naming itself and offering its own first", () => {
    const found = actionTimeoutRules(context([action("pay")]));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      code: "limits.timeout-required",
      message: timeoutRequiredMessage("pay", "@Action", "set its own timeout, or "),
      nodes: ["pay"],
    });
  });

  it("a code router and a code arbiter are required one too, and offered an own timeout first", () => {
    const found = actionTimeoutRules(
      context([router("pick", DecidedBy.Code)], { edges: [launching(CodeJudge)] }),
    );
    expect(found.map((one) => [one.code, one.message, one.nodes])).toEqual([
      [
        "limits.timeout-required",
        timeoutRequiredMessage("pick", "code @Router", "set its own timeout, or "),
        ["pick"],
      ],
      [
        "limits.timeout-required",
        timeoutRequiredMessage("code-judge", "code @Arbiter", "set its own timeout, or "),
        ["code-judge"],
      ],
    ]);
    // the arbiter is reported once, however many launches name it
    expect(
      actionTimeoutRules(context([], { edges: [launching(CodeJudge), launching(CodeJudge)] })),
    ).toHaveLength(1);
  });

  it("a code router's and a code arbiter's own timeout counts, and a bad one is refused with the node", () => {
    expect(
      actionTimeoutRules(
        context([router("pick", DecidedBy.Code, 1000)], { edges: [launching(OwnTimeoutJudge)] }),
      ),
    ).toEqual([]);
    const found = actionTimeoutRules(
      context([router("pick", DecidedBy.Code, 0)], { edges: [launching(BadTimeoutJudge)] }),
    );
    expect(found.map((one) => [one.code, one.message, one.nodes])).toEqual([
      ["limits.timeout-invalid", `pick: ${String(timeoutProblemOf("timeout", 0))}`, ["pick"]],
      [
        "limits.timeout-invalid",
        `bad-timeout-judge: ${String(timeoutProblemOf("timeout", 0))}`,
        ["bad-timeout-judge"],
      ],
    ]);
    // an own timeout stands in for the cascade's, a default too
    expect(
      actionTimeoutRules(
        context([router("pick", DecidedBy.Code)], {
          workflow: { defaults: { actions: { timeout: 1000 } } },
          edges: [launching(CodeJudge)],
        }),
      ),
    ).toEqual([]);
  });

  it("a model router, a model arbiter, a class that is no arbiter and an edge that launches nothing are not user code", () => {
    expect(
      actionTimeoutRules(
        context([router("model", DecidedBy.Model)], {
          edges: [launching(ModelJudge), launching(Plain), {}, launching(undefined)],
        }),
      ),
    ).toEqual([]);
  });

  it("an own timeout that is no duration is refused with the node; a good one, or a default, is not", () => {
    const found = actionTimeoutRules(context([action("pay", 0), action("fine", 1000)]));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      code: "limits.timeout-invalid",
      message: "pay: timeout is 0 ms, not above 0 — give it with units: seconds(30)",
      nodes: ["pay"],
    });
    const defaulted = actionTimeoutRules(
      context([action("pay"), router("pick", DecidedBy.Code)], {
        workflow: { defaults: { actions: { timeout: 1000 } } },
      }),
    );
    expect(defaulted).toEqual([]);
  });

  it("a default that is no duration is reported once, with the workflow, before the actions", () => {
    const found = actionTimeoutRules(
      context([action("pay", 0)], { workflow: { defaults: { actions: { timeout: "soon" } } } }),
    );
    expect(found.map((one) => [one.code, one.message, one.nodes])).toEqual([
      [
        "limits.timeout-invalid",
        "defaults.actions.timeout is soon, not a duration — give it with units: seconds(30)",
        ["wf"],
      ],
      [
        "limits.timeout-invalid",
        "pay: timeout is 0 ms, not above 0 — give it with units: seconds(30)",
        ["pay"],
      ],
    ]);
  });
});

class StartNode {
  readonly node = true;
}
const path = { kind: ComponentKind.WorkflowStart, node: StartNode };
const placed = (node: string, depth: number, source = path) => ({ node, depth, path: source });
const walked = (...placements: readonly unknown[]) =>
  ({ placements, workflow: undefined }) as never;
const depthContext = (placements: readonly unknown[], limit?: number) =>
  ({
    workflow: {
      name: "wf",
      ...(limit === undefined ? {} : { executionLimits: { maxPathDepth: limit } }),
    },
    walked: walked(...placements),
  }) as never;

describe("the depth of a path", () => {
  it("the limit is 4 by default; a path that nests more is reported once, at its deepest node", () => {
    expect(DEFAULT_MAX_PATH_DEPTH).toBe(4);
    const found = depthRules(depthContext([placed("a", 5), placed("b", 7), placed("c", 6)]));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ code: "flow.path-too-deep", nodes: ["b"] });
    expect(found[0]?.message).toBe(
      "wf: the path onStart(StartNode) nests 7 levels at b (limit 4) — move the branch into a child workflow (agboss generate workflow …)",
    );
    expect(depthRules(depthContext([placed("a", 4)]))).toEqual([]);
  });

  it("at equal depth the first by name is the deepest, whatever the order the nodes come in", () => {
    for (const order of [
      [placed("m", 6), placed("b", 6), placed("z", 6)],
      [placed("z", 6), placed("b", 6), placed("m", 6)],
      [placed("b", 6), placed("z", 6), placed("m", 6)],
    ])
      expect(depthRules(depthContext(order))[0]?.nodes).toEqual(["b"]);
  });

  it("a deeper node after a shallower one wins, a shallower one after a deeper one does not", () => {
    expect(depthRules(depthContext([placed("a", 5), placed("b", 6)]))[0]?.nodes).toEqual(["b"]);
    expect(depthRules(depthContext([placed("a", 6), placed("b", 5)]))[0]?.nodes).toEqual(["a"]);
  });

  it("a shallower node with an earlier name does not win over a deeper one", () => {
    expect(depthRules(depthContext([placed("z", 6), placed("a", 5)]))[0]?.nodes).toEqual(["z"]);
    expect(depthRules(depthContext([placed("a", 5), placed("z", 6)]))[0]?.nodes).toEqual(["z"]);
    expect(depthRules(depthContext([placed("a", 6), placed("a", 6)]))[0]?.nodes).toEqual(["a"]);
  });

  it("the limit of the workflow replaces the default, and each path is reported with its own deepest node", () => {
    expect(depthRules(depthContext([placed("a", 5)], 5))).toEqual([]);
    expect(depthRules(depthContext([placed("a", 3)], 2))).toHaveLength(1);
    const other = { kind: ComponentKind.Agent, node: Plain };
    const found = depthRules(depthContext([placed("a", 6), placed("x", 9, other as never)]));
    expect(found.map((one) => one.nodes)).toEqual([["a"], ["x"]]);
    expect(found[1]?.message).toContain("onAgent(Plain)");
  });
});

describe("the weights of a start's nodes, as the report lists them", () => {
  const nodeOf = (name: string, kind: ComponentKind) => node(name, kind as never);
  const table =
    (weights: Record<string, readonly [number, number]>) =>
    (one: FlowNode): VisitBound => {
      const [time, tokens] = weights[one.name] ?? [0, 0];
      return { time, tokens, rollback: 0, label: `${one.name} label` };
    };

  it("lists the parts of time and of tokens by name, whatever the order of the graph's nodes", () => {
    const graph = graphOf(
      [
        nodeOf("S", ComponentKind.WorkflowStart),
        nodeOf("zeta", ComponentKind.Agent),
        nodeOf("alpha", ComponentKind.Agent),
        nodeOf("mid", ComponentKind.Agent),
        nodeOf("F", ComponentKind.WorkflowFinish),
      ],
      [edge("S", "zeta"), edge("zeta", "alpha"), edge("alpha", "mid"), edge("mid", "F")],
      ["S"],
    );
    const bounds = ownBoundsOf(
      graph,
      named("S"),
      10,
      table({ zeta: [1, 0], alpha: [2, 5], mid: [3, 6] }),
    );
    expect(bounds.parts).toEqual(["alpha: alpha label", "mid: mid label", "zeta: zeta label"]);
    expect(bounds.tokenParts).toEqual(["alpha: alpha label", "mid: mid label"]);
  });

  it("a launch branch the graph does not have weighs nothing; an edge of another kind carries no branches", () => {
    const graph = graphOf(
      [
        nodeOf("S", ComponentKind.WorkflowStart),
        nodeOf("A", ComponentKind.Agent),
        nodeOf("F", ComponentKind.WorkflowFinish),
      ],
      [edge("S", "A"), join("A", "F", [branch("ghost", 3, true)])],
      ["S"],
    );
    expect(ownBoundsOf(graph, named("S"), 10, table({ A: [7, 1] }))).toMatchObject({
      time: 7,
      tokens: 1,
    });
    const launching = graphOf(
      [
        nodeOf("S", ComponentKind.WorkflowStart),
        nodeOf("A", ComponentKind.Agent),
        nodeOf("B", ComponentKind.Agent),
        nodeOf("F", ComponentKind.WorkflowFinish),
      ],
      [
        edge("S", "A"),
        edge("A", "B", EdgeKind.Launch, { launch: { branches: [branch("B", 2, true)] } }),
        edge("A", "F"),
      ],
      ["S"],
    );
    expect(mostRunning(launching, launching.edges[1] as never)).toBe(0);
    expect(
      mostRunning(
        launching,
        edge("A", "F", EdgeKind.Next, { launch: { branches: [branch("B", 2, true)] } }),
      ),
    ).toBe(0);
    expect(mostRunning(launching, join("A", "F", [branch("B", 2, true)]))).toBe(2);
  });
});

describe("the worst case of a call with children, in steps and by name", () => {
  const workflowNode = (
    name: string,
    component: abstract new () => unknown,
    more: object = {},
  ): FlowNode =>
    ({
      name,
      kind: ComponentKind.Workflow,
      component,
      declaration: declarationOf(component),
      ...more,
    }) as never;
  const parent = (last: ReturnType<typeof edge>, more: object = {}) =>
    graphOf(
      [
        node("S", ComponentKind.WorkflowStart),
        node("A", ComponentKind.Agent),
        workflowNode("W", CompanyReviewWorkflow, more),
      ],
      [edge("S", "A"), last],
      ["S"],
    );
  const perItem = (maxItems: number) =>
    edge("A", "W", EdgeKind.Launch, {
      launch: {
        launcher: "A",
        call: "forEachItem",
        listed: ["W"],
        branches: [],
        isRouterLaunch: false,
        items: {},
        maxItems,
      },
    });

  const caseOf = (
    graph: ReturnType<typeof parent>,
    limits: Limits = { maxSteps: 50 },
    self: Class = Object,
  ) => {
    const [worst] = worstCasesOf(graph, limits, self, declaredExecutionLimitsOf);
    if (worst === undefined) throw new Error("the graph has a start");
    return worst;
  };

  it("the steps of the tree are the steps of the call and of every child, each child as often as it starts", () => {
    const one = caseOf(parent(perItem(1)));
    const three = caseOf(parent(perItem(3)));
    const child = one.children[0]?.worst;
    if (child === undefined) throw new Error("one child");
    expect(child.treeSteps).toBeGreaterThan(1);
    expect(one.treeSteps).toBe(one.steps + child.treeSteps);
    expect(three.treeSteps).toBe(three.steps + 3 * child.treeSteps);
  });

  it("the call and its child are named by their workflows' declared names, or the class's own", () => {
    const worst = caseOf(parent(perItem(1)));
    expect(worst.workflow).toBe("Object");
    expect(worst.children[0]?.worst.workflow).toBe("company-review-workflow");
  });

  it("a launch of the workflow itself is a recursive child", () => {
    const self = parent(perItem(1), { recursionOf: CompanyReviewWorkflow });
    const [worst] = worstCasesOf(
      self,
      { maxSteps: 50, maxDepth: 3 },
      CompanyReviewWorkflow,
      declaredExecutionLimitsOf,
    );
    expect(worst?.children[0]?.isRecursive).toBe(true);
    expect(worst?.workflow).toBe("company-review-workflow");
    const [plain] = worstCasesOf(
      parent(perItem(1)),
      { maxSteps: 50 },
      Object,
      declaredExecutionLimitsOf,
    );
    expect(plain?.children[0]?.isRecursive).toBe(false);
  });
});
