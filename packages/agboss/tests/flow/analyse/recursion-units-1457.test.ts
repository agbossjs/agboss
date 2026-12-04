import { describe, expect, it } from "vitest";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import {
  EdgeKind,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
} from "../../../src/flow/analyse/flow-graph.js";
import {
  isRouterBranch,
  lastLevelOptionsOf,
  recursionOf,
  RecursionDecider,
} from "../../../src/flow/analyse/recursion.js";
import { listOf } from "../../../src/flow/dto-wrappers.js";

/**
 * #1457 (shard `flow-launch`): where a workflow recurses, on graphs written as the data they are: the branches, who decides
 * each, the options that launch the workflow itself before another branch decides.
 */

class AlphaDto {
  readonly marker = "a";
}
class BetaDto {
  readonly marker = "b";
}
class GammaDto {
  readonly marker = "g";
}

const named = (text: string): ComponentName => text as never;

const node = (
  name: string,
  kind: ComponentKind,
  options: object = {},
  recursionOf?: object,
): FlowNode =>
  ({
    name: named(name),
    kind,
    component: class {
      readonly marker = "plain";
    },
    declaration: { kind, options },
    ...(recursionOf === undefined ? {} : { recursionOf }),
  }) as never;

const edge = (from: string, to: string, kind: EdgeKind, variant?: object): FlowEdge =>
  ({
    from: named(from),
    to: named(to),
    kind,
    writes: variant === undefined ? [] : [{ shape: variant, isCase: true }],
  }) as never;

const graphOf = (nodes: readonly FlowNode[], edges: readonly FlowEdge[]): FlowGraph => ({
  nodes: new Map(nodes.map((one) => [one.name, one])),
  edges,
  starts: [],
});

const SELF = class SelfWorkflow {
  readonly marker = "self";
};

describe("#1457 where a workflow recurses", () => {
  it("none, when no node is the workflow itself", () => {
    const graph = graphOf(
      [node("pick-agent", ComponentKind.Agent), node("end-action", ComponentKind.Action)],
      [edge("pick-agent", "end-action", EdgeKind.Case, AlphaDto)],
    );

    expect(recursionOf(graph, 3)).toBeUndefined();
  });

  it("an agent's variant that leads to the workflow itself: the options sorted, the recursive ones named; maxDepth kept", () => {
    const graph = graphOf(
      [
        node("pick-agent", ComponentKind.Agent),
        node("again-workflow", ComponentKind.Workflow, {}, SELF),
        node("stop-action", ComponentKind.Action),
        node("go-action", ComponentKind.Action),
      ],
      [
        edge("pick-agent", "stop-action", EdgeKind.Case, BetaDto),
        edge("pick-agent", "go-action", EdgeKind.Case, GammaDto),
        edge("pick-agent", "again-workflow", EdgeKind.Case, AlphaDto),
        edge("go-action", "again-workflow", EdgeKind.Next),
      ],
    );

    expect(recursionOf(graph, 3)).toStrictEqual({
      maxDepth: 3,
      branches: [
        {
          node: "pick-agent",
          decider: RecursionDecider.Agent,
          options: ["AlphaDto", "BetaDto", "GammaDto"],
          recursive: ["AlphaDto", "GammaDto"],
        },
      ],
    });
    expect(recursionOf(graph, undefined)).toStrictEqual({
      branches: [
        {
          node: "pick-agent",
          decider: RecursionDecider.Agent,
          options: ["AlphaDto", "BetaDto", "GammaDto"],
          recursive: ["AlphaDto", "GammaDto"],
        },
      ],
    });
  });

  it("who decides: an agent, a model router, a code router, anything else is data", () => {
    const graph = graphOf(
      [
        node("pick-agent", ComponentKind.Agent),
        node("model-router", ComponentKind.Router, { decidedBy: "model" }),
        node("code-router", ComponentKind.Router, { decidedBy: "code" }),
        node("data-action", ComponentKind.Action),
        node("again-workflow", ComponentKind.Workflow, {}, SELF),
        node("exit-action", ComponentKind.Action),
      ],
      [
        edge("code-router", "again-workflow", EdgeKind.Route),
        edge("code-router", "exit-action", EdgeKind.Route),
        edge("data-action", "again-workflow", EdgeKind.Case, AlphaDto),
        edge("model-router", "again-workflow", EdgeKind.Route),
        edge("pick-agent", "again-workflow", EdgeKind.Case, AlphaDto),
      ],
    );

    const found = recursionOf(graph, 2);

    expect(
      found?.branches.map((one) => [one.node, one.decider, one.options, one.recursive]),
    ).toEqual([
      ["pick-agent", RecursionDecider.Agent, ["AlphaDto"], ["AlphaDto"]],
      ["model-router", RecursionDecider.ModelRouter, ["again-workflow"], ["again-workflow"]],
      [
        "code-router",
        RecursionDecider.CodeRouter,
        ["again-workflow", "exit-action"],
        ["again-workflow"],
      ],
      ["data-action", RecursionDecider.Data, ["AlphaDto"], ["AlphaDto"]],
    ]);
  });

  it("a path is followed along its launches and joins and stops at the next branch", () => {
    const graph = graphOf(
      [
        node("first-agent", ComponentKind.Agent),
        node("second-agent", ComponentKind.Agent),
        node("launch-action", ComponentKind.Action),
        node("branch-agent", ComponentKind.Agent),
        node("again-workflow", ComponentKind.Workflow, {}, SELF),
        node("other-action", ComponentKind.Action),
        node("end-action", ComponentKind.Action),
      ],
      [
        // first: one option through a launch and a join to the next branch, which is its own
        edge("first-agent", "launch-action", EdgeKind.Case, AlphaDto),
        edge("launch-action", "branch-agent", EdgeKind.Launch),
        edge("branch-agent", "end-action", EdgeKind.Case, BetaDto),
        edge("branch-agent", "again-workflow", EdgeKind.Case, GammaDto),
        // first: another through a route and a join, straight to the workflow
        edge("first-agent", "other-action", EdgeKind.Case, BetaDto),
        edge("other-action", "second-agent", EdgeKind.Join),
        edge("second-agent", "again-workflow", EdgeKind.Next),
      ],
    );

    const found = recursionOf(graph, 5);

    expect(found?.branches.map((one) => [one.node, one.recursive])).toEqual([
      ["first-agent", ["BetaDto"]],
      ["branch-agent", ["GammaDto"]],
    ]);
  });

  it("an error side path is no recursion, and no option", () => {
    const graph = graphOf(
      [
        node("pick-agent", ComponentKind.Agent),
        node("again-workflow", ComponentKind.Workflow, {}, SELF),
        node("end-action", ComponentKind.Action),
        node("handler-action", ComponentKind.Action),
      ],
      [
        edge("pick-agent", "end-action", EdgeKind.Case, AlphaDto),
        edge("pick-agent", "handler-action", EdgeKind.Error),
        edge("pick-agent", "again-workflow", EdgeKind.JoinError, BetaDto),
        edge("handler-action", "again-workflow", EdgeKind.Error),
        edge("end-action", "again-workflow", EdgeKind.JoinError),
      ],
    );

    expect(recursionOf(graph, 5)?.branches).toEqual([]);
  });

  it("a node that is not a branch has no options; a cycle of steps ends", () => {
    const graph = graphOf(
      [
        node("pick-agent", ComponentKind.Agent),
        node("loop-action", ComponentKind.Action),
        node("loop-agent", ComponentKind.Agent),
        node("again-workflow", ComponentKind.Workflow, {}, SELF),
        node("end-action", ComponentKind.Action),
      ],
      [
        edge("pick-agent", "loop-action", EdgeKind.Case, AlphaDto),
        edge("pick-agent", "again-workflow", EdgeKind.Case, BetaDto),
        edge("loop-action", "loop-agent", EdgeKind.Next),
        edge("loop-agent", "loop-action", EdgeKind.Next),
        edge("loop-agent", "end-action", EdgeKind.Next),
        edge("pick-agent", "end-action", EdgeKind.Case, GammaDto),
      ],
    );

    expect(
      recursionOf(graph, 5)?.branches.map((one) => [one.node, one.options, one.recursive]),
    ).toEqual([["pick-agent", ["AlphaDto", "BetaDto", "GammaDto"], ["BetaDto"]]]);
  });

  it("a node that is a branch stops the look, whatever else leaves it", () => {
    const graph = graphOf(
      [
        node("pick-agent", ComponentKind.Agent),
        node("mid-agent", ComponentKind.Agent),
        node("again-workflow", ComponentKind.Workflow, {}, SELF),
        node("end-action", ComponentKind.Action),
      ],
      [
        edge("pick-agent", "mid-agent", EdgeKind.Case, BetaDto),
        edge("pick-agent", "end-action", EdgeKind.Case, AlphaDto),
        // mid chooses by one variant, and also goes on to the workflow itself
        edge("mid-agent", "end-action", EdgeKind.Case, GammaDto),
        edge("mid-agent", "again-workflow", EdgeKind.Next),
      ],
    );

    expect(recursionOf(graph, 5)?.branches).toEqual([]);
  });

  it("every edge of an option is looked at, the first as well as the last", () => {
    const graph = graphOf(
      [
        node("pick-agent", ComponentKind.Agent),
        node("again-workflow", ComponentKind.Workflow, {}, SELF),
        node("end-action", ComponentKind.Action),
      ],
      [
        edge("pick-agent", "again-workflow", EdgeKind.Case, AlphaDto),
        edge("pick-agent", "end-action", EdgeKind.Case, AlphaDto),
      ],
    );

    expect(recursionOf(graph, 5)?.branches.map((one) => one.recursive)).toEqual([["AlphaDto"]]);
  });

  it("an option is recursive when one of its edges is, not only when all of them are", () => {
    const graph = graphOf(
      [
        node("pick-agent", ComponentKind.Agent),
        node("again-workflow", ComponentKind.Workflow, {}, SELF),
        node("end-action", ComponentKind.Action),
      ],
      [
        edge("pick-agent", "end-action", EdgeKind.Case, AlphaDto),
        edge("pick-agent", "again-workflow", EdgeKind.Case, AlphaDto),
      ],
    );

    expect(recursionOf(graph, 5)?.branches.map((one) => one.recursive)).toEqual([["AlphaDto"]]);
  });

  it("a case that writes a list or an optional is no option; a case's variant is the class name", () => {
    const graph = graphOf(
      [
        node("pick-agent", ComponentKind.Agent),
        node("again-workflow", ComponentKind.Workflow, {}, SELF),
      ],
      [
        edge("pick-agent", "again-workflow", EdgeKind.Case, listOf(AlphaDto)),
        edge("pick-agent", "again-workflow", EdgeKind.Next),
      ],
    );

    expect(recursionOf(graph, 5)?.branches).toEqual([]);
  });
});

describe("#1457 what a branch keeps on the last level", () => {
  const branch = (decider: RecursionDecider) => ({
    node: named("pick-agent"),
    decider,
    options: ["a", "b", "c"],
    recursive: ["b"],
  });

  it("every option but the recursive ones", () => {
    expect(lastLevelOptionsOf(branch(RecursionDecider.Agent))).toEqual(["a", "c"]);
  });

  it("a router's options are routes; an agent's and data's are variants", () => {
    expect(isRouterBranch(branch(RecursionDecider.ModelRouter))).toBe(true);
    expect(isRouterBranch(branch(RecursionDecider.CodeRouter))).toBe(true);
    expect(isRouterBranch(branch(RecursionDecider.Agent))).toBe(false);
    expect(isRouterBranch(branch(RecursionDecider.Data))).toBe(false);
  });
});
