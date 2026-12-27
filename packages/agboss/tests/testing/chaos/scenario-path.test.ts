import { describe, expect, it } from "vitest";
import { EdgeKind, type FlowEdge } from "../../../src/flow/analyse/flow-graph.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import { scenarioOrder } from "../../../src/testing/chaos/scenario-path.js";
import { FuzzRng } from "../../../src/testing/fuzz/fuzz-rng.js";

/** #1625: the way a crash-recovery run with no script takes — never an error path, always to an end. */

const edge = (from: string, kind: EdgeKind, to: string, caseKey?: string): FlowEdge => ({
  from: from as ComponentName,
  to: to as ComponentName,
  kind,
  writes: [],
  ...(caseKey === undefined ? {} : { caseKey }),
});

const SEEDS = Array.from({ length: 24 }, (_, seed) => seed);

/** Every order `node` gets over the seeds, once each. */
const ordersOf = (edges: readonly FlowEdge[], node: string): unknown[] => {
  const texts = SEEDS.map((seed) => JSON.stringify(scenarioOrder(edges, node, new FuzzRng(seed))));
  return [...new Set(texts)].sort().map((text) => JSON.parse(text) as unknown);
};

describe("scenarioOrder", () => {
  it("a node with no choice of its own gives any value; its error path is never ordered", () => {
    const edges = [
      edge("charge", EdgeKind.Next, "paid"),
      edge("charge", EdgeKind.Error, "declined"),
    ];

    expect(ordersOf(edges, "charge")).toEqual([{ kind: "give" }]);
  });

  it("the seed picks among a oneOf's variants and among a router's routes", () => {
    const edges = [
      edge("triage", EdgeKind.Case, "small-step", "SmallDto"),
      edge("triage", EdgeKind.Case, "large-step", "LargeDto"),
      edge("small-step", EdgeKind.Next, "gate"),
      edge("large-step", EdgeKind.Next, "gate"),
      edge("gate", EdgeKind.Route, "held"),
      edge("gate", EdgeKind.Route, "shipped"),
    ];

    expect(ordersOf(edges, "triage")).toEqual([
      { kind: "give", variant: "LargeDto" },
      { kind: "give", variant: "SmallDto" },
    ]);
    expect(ordersOf(edges, "gate")).toEqual([
      { kind: "route", target: "held" },
      { kind: "route", target: "shipped" },
    ]);
  });

  it("the same seed gives the same order, however often it is asked", () => {
    const edges = [edge("gate", EdgeKind.Route, "held"), edge("gate", EdgeKind.Route, "shipped")];

    for (const seed of SEEDS)
      expect(scenarioOrder(edges, "gate", new FuzzRng(seed))).toEqual(
        scenarioOrder(edges, "gate", new FuzzRng(seed)),
      );
  });

  it("a way that leaves the loop is taken whatever the seed", () => {
    const edges = [
      edge("write", EdgeKind.Next, "review"),
      edge("review", EdgeKind.Route, "write"),
      edge("review", EdgeKind.Route, "done"),
    ];

    expect(ordersOf(edges, "review")).toEqual([{ kind: "route", target: "done" }]);
  });

  it("a way that leaves the loop is taken even when the looping way is closer to an end", () => {
    const edges = [
      edge("start", EdgeKind.Route, "loop"),
      edge("start", EdgeKind.Route, "exit-a"),
      edge("loop", EdgeKind.Route, "start"),
      edge("loop", EdgeKind.Route, "done"),
      edge("exit-a", EdgeKind.Next, "exit-b"),
      edge("exit-b", EdgeKind.Next, "exit-c"),
      edge("exit-c", EdgeKind.Next, "done"),
    ];

    expect(ordersOf(edges, "start")).toEqual([{ kind: "route", target: "exit-a" }]);
  });

  it("reaches ignores edges from unrelated nodes", () => {
    const edges = [
      edge("hub", EdgeKind.Route, "branch"),
      edge("hub", EdgeKind.Route, "out"),
      edge("other", EdgeKind.Next, "hub"),
      edge("branch", EdgeKind.Next, "mid"),
      edge("mid", EdgeKind.Next, "branch"),
      edge("out", EdgeKind.Next, "done"),
    ];

    expect(ordersOf(edges, "hub")).toEqual([
      { kind: "route", target: "branch" },
      { kind: "route", target: "out" },
    ]);
  });

  it("inside a loop every way of which stays in it, the way nearest to an end is taken", () => {
    const edges = [
      // plan → { research → review, review }; review → { plan, done }: both ways of plan come back to it
      edge("plan", EdgeKind.Route, "research"),
      edge("plan", EdgeKind.Route, "review"),
      edge("research", EdgeKind.Next, "review"),
      edge("review", EdgeKind.Route, "plan"),
      edge("review", EdgeKind.Route, "done"),
    ];

    expect(ordersOf(edges, "plan")).toEqual([{ kind: "route", target: "review" }]);
  });

  it("a launched branch is no end: the join's way counts", () => {
    const edges = [
      // fan's branch ends nowhere by itself; back → fan is two steps from the end, back → near one
      edge("back", EdgeKind.Route, "fan"),
      edge("back", EdgeKind.Route, "near"),
      edge("fan", EdgeKind.Launch, "branch"),
      edge("fan", EdgeKind.Join, "far"),
      edge("far", EdgeKind.Next, "near"),
      edge("near", EdgeKind.Route, "back"),
      edge("near", EdgeKind.Route, "done"),
    ];

    expect(ordersOf(edges, "back")).toEqual([{ kind: "route", target: "near" }]);
  });

  it("a loop with no end at all still gives an order", () => {
    const edges = [edge("a", EdgeKind.Route, "b"), edge("b", EdgeKind.Next, "a")];

    expect(ordersOf(edges, "a")).toEqual([{ kind: "route", target: "b" }]);
  });
});
