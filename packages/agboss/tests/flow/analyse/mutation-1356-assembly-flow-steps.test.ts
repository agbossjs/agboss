/**
 * #1356 (shard `assembly-flow`): the step bounds read on graphs built by hand — a router counted by 0.1.0's default, the
 * edge of "equal to it", the warning's start, a weight-0 branch of a join and of a cycle, and the history ttl's exact words.
 */
import { describe, expect, it } from "vitest";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { EdgeKind } from "../../../src/flow/analyse/flow-graph.js";
import { stepsRules, maxStepsOf } from "../../../src/flow/analyse/steps.js";
import { stepsAboveOldDefaultWarnings } from "../../../src/flow/analyse/steps-default.js";
import { boundedStepsFrom } from "../../../src/flow/analyse/strongly-connected.js";
import { historyTtlRules } from "../../../src/flow/analyse/rules/history-ttl.js";
import type { AnalysisContext } from "../../../src/flow/analyse/rules/context.js";
import { branch, contextOf, edge, graphOf, join, named, node } from "./graph-fixture.js";
import { days } from "../../../src/units/index.js";

const start = (name: string) => node(name, ComponentKind.WorkflowStart);
const router = (name: string) => node(name, ComponentKind.Router);
const action = (name: string) => node(name, ComponentKind.Action);
const finish = (name: string) => node(name, ComponentKind.WorkflowFinish);

describe("#1356: [limits.max-steps-above-0.1.0-default]", () => {
  /** A router and `n` actions in a row: 0.1.0 counted the router only, so its default allowed 3. */
  const chain = (n: number) => {
    const actions = Array.from({ length: n }, (_, i) => action(`X${String(i + 1)}`));
    const names = ["S", "R", ...actions.map((a) => a.name), "F"];
    return graphOf(
      [start("S"), router("R"), ...actions, finish("F")],
      names.slice(1).map((to, i) => edge(names[i] ?? "", to)),
      ["S"],
    );
  };

  it("counts a router as a step of 0.1.0 and names the start", () => {
    expect(
      stepsAboveOldDefaultWarnings(contextOf(chain(3))).map(({ code, message, nodes }) => ({
        code,
        message,
        nodes,
      })),
    ).toEqual([
      {
        code: "limits.max-steps-above-0.1.0-default",
        message:
          "the worst case from S takes 4 steps, more than the 3 that 0.1.0's default maxSteps — (agents + routers) × 3 — allowed: actions and external tasks count as steps now, and the default is 12. Set @Workflow({ executionLimits: { maxSteps } }) to choose the bound",
        nodes: ["S"],
      },
    ]);
  });

  it("a worst case equal to what 0.1.0 allowed is no warning", () => {
    expect(stepsAboveOldDefaultWarnings(contextOf(chain(2)))).toEqual([]);
  });

  it("a cycle has no worst case but `maxSteps` itself: no warning", () => {
    const graph = graphOf(
      [start("S"), router("R"), action("X"), finish("F")],
      [edge("S", "R"), edge("R", "X"), edge("X", "R"), edge("R", "F")],
      ["S"],
    );

    expect(stepsAboveOldDefaultWarnings(contextOf(graph))).toEqual([]);
  });

  it("reads a workflow that has no executionLimits at all", () => {
    const context: AnalysisContext = {
      workflow: { name: "bare-workflow" },
      graph: chain(3),
    } as never;

    expect(stepsAboveOldDefaultWarnings(context)).toHaveLength(1);
  });
});

describe("#1356: a weight-0 node among the counted ones", () => {
  it("a join's always-running branch of weight 0 adds no step to the shortest path", () => {
    const graph = graphOf(
      [start("S"), router("L"), node("C", ComponentKind.Workflow), finish("F")],
      [edge("S", "L"), edge("L", "C", EdgeKind.Launch), join("L", "F", [branch("C", 2, true)])],
      ["S"],
    );

    expect(stepsRules(contextOf(graph, 5))).toEqual([]);
  });

  it("a bounded node of a cycle that counts no step adds no visit to the worst case", () => {
    // declared as an agent with maxVisits 3, but of weight 0 (a hand-built node: kind and declaration differ)
    const bounded = {
      ...node("A", ComponentKind.WorkflowStart),
      declaration: node("A", ComponentKind.Agent, 3).declaration,
    };
    const graph = graphOf([bounded, action("B")], [edge("A", "B"), edge("B", "A")], ["A"]);

    expect(boundedStepsFrom(graph, named("A"))).toEqual({ most: 4, loops: ["A (maxVisits 3)"] });
    expect(maxStepsOf(graph, undefined)).toBe(3);
  });
});

describe("#1356: [limits.history-ttl-*] words", () => {
  const rulesOf = (historyTtl: unknown) =>
    historyTtlRules({ workflow: { name: "kept-workflow", historyTtl } } as never);

  it("names a workflow that sets none, by its name", () => {
    expect(rulesOf(undefined)).toEqual([
      {
        code: "limits.history-ttl-required",
        message:
          "kept-workflow sets no historyTtl — @Workflow({ historyTtl: days(90) }) keeps the history of its finished executions for 90 days at most; Ttl.Forever keeps it as long as the application does and Ttl.None keeps none",
        nodes: ["kept-workflow"],
      },
    ]);
  });

  it("names a value that is none of the durations, and a number as text is not one", () => {
    expect(rulesOf("5")).toEqual([
      {
        code: "limits.history-ttl-invalid",
        message:
          "kept-workflow has historyTtl: a string, not a duration above 0, Ttl.Forever or Ttl.None — @Workflow({ historyTtl: days(90) }) keeps the history of its finished executions for 90 days at most",
        nodes: ["kept-workflow"],
      },
    ]);
  });
});
