/**
 * #1462: the worst case of a start in time, output tokens and rollback, on graphs built by hand — the same
 * longest path as the steps' worst case, each visit weighed by what the assembly says it can take. The shard
 * `assembly-rules` mutates `worst-bounds.ts`.
 */
import { describe, expect, it } from "vitest";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { EdgeKind, type FlowNode } from "../../../src/flow/analyse/flow-graph.js";
import { ownBoundsOf, type VisitBound } from "../../../src/flow/analyse/worst-bounds.js";
import { branch, edge, graphOf, join, named, node } from "./graph-fixture.js";

const start = (name: string) => node(name, ComponentKind.WorkflowStart);
const agent = (name: string, maxVisits?: unknown) => node(name, ComponentKind.Agent, maxVisits);
const action = (name: string) => node(name, ComponentKind.Action);
const finish = (name: string) => node(name, ComponentKind.WorkflowFinish);

/** What each named node weighs: `time`, `tokens`, `rollback` of one visit. */
const weighing =
  (table: Record<string, readonly [number, number, number?]>) =>
  (one: FlowNode): VisitBound => {
    const [time, tokens, rollback] = table[one.name] ?? [0, 0, 0];
    return { time, tokens, rollback: rollback ?? 0, label: `${String(time)} ms` };
  };

describe("#1462: the worst case of a start in time, tokens and rollback", () => {
  const chain = graphOf(
    [start("S"), agent("A"), action("B"), finish("F")],
    [edge("S", "A"), edge("A", "B"), edge("B", "F")],
    ["S"],
  );

  it("adds the weights along the longest path, each measure on its own", () => {
    const bounds = ownBoundsOf(
      chain,
      named("S"),
      10,
      weighing({ A: [1000, 500], B: [200, 0, 300] }),
    );

    expect(bounds).toEqual({
      start: "S",
      time: 1200,
      tokens: 500,
      rollback: 300,
      parts: ["A: 1000 ms", "B: 200 ms"],
      tokenParts: ["A: 1000 ms"],
    });
  });

  it("takes the heavier of two ways out, never both", () => {
    const fork = graphOf(
      [start("S"), agent("A"), agent("B"), finish("F")],
      [edge("S", "A"), edge("S", "B"), edge("A", "F"), edge("B", "F")],
      ["S"],
    );

    expect(
      ownBoundsOf(fork, named("S"), 10, weighing({ A: [100, 900], B: [700, 10] })),
    ).toMatchObject({ time: 700, tokens: 900 });
  });

  it("counts a loop's bounded node maxVisits times", () => {
    const loop = graphOf(
      [start("S"), agent("A", 3), action("B"), finish("F")],
      [edge("S", "A"), edge("A", "B"), edge("B", "A"), edge("B", "F")],
      ["S"],
    );

    expect(
      ownBoundsOf(loop, named("S"), 100, weighing({ A: [1000, 10], B: [50, 0] })),
    ).toMatchObject({ time: 3 * 1000 + 4 * 50, tokens: 30 });
  });

  it("falls back to maxSteps times the heaviest visit when a cycle has no maxVisits", () => {
    const open = graphOf(
      [start("S"), action("A"), action("B"), finish("F")],
      [edge("S", "A"), edge("A", "B"), edge("B", "A"), edge("B", "F")],
      ["S"],
    );

    expect(ownBoundsOf(open, named("S"), 5, weighing({ A: [100, 0], B: [300, 0] }))).toMatchObject({
      time: 5 * 300,
    });
  });

  it("never exceeds what maxSteps lets a bounded path take", () => {
    expect(
      ownBoundsOf(chain, named("S"), 1, weighing({ A: [1000, 500], B: [200, 0] })),
    ).toMatchObject({ time: 1000, tokens: 500 });
  });

  it("adds the branches of a join, a per-item launch maxItems times", () => {
    const launched = (perItem?: { maxItems?: number }) =>
      graphOf(
        [start("S"), agent("L"), action("B"), finish("F")],
        [
          edge("S", "L"),
          edge("L", "B", EdgeKind.Launch),
          join("L", "F", [branch("B", 2, true)], perItem),
        ],
        ["S"],
      );
    const weights = weighing({ L: [10, 1], B: [100, 5] });

    expect(ownBoundsOf(launched(), named("S"), 50, weights)).toMatchObject({
      time: 10 + 2 * 100,
      tokens: 1 + 2 * 5,
    });
    expect(ownBoundsOf(launched({ maxItems: 3 }), named("S"), 50, weights)).toMatchObject({
      time: 10 + 6 * 100,
    });
    // no maxItems: the steps the execution may take bound it
    expect(ownBoundsOf(launched({}), named("S"), 4, weights)).toMatchObject({ time: 4 * 100 });
  });

  it("is zero for a graph with nothing that weighs, and lists no part", () => {
    expect(ownBoundsOf(chain, named("S"), 10, weighing({}))).toEqual({
      start: "S",
      time: 0,
      tokens: 0,
      rollback: 0,
      parts: [],
      tokenParts: [],
    });
  });

  it("names only the nodes a start can reach, and weighs only its own path", () => {
    const twoStarts = graphOf(
      [start("S1"), start("S2"), agent("A"), agent("B"), finish("F")],
      [edge("S1", "A"), edge("A", "F"), edge("S2", "B"), edge("B", "F")],
      ["S1", "S2"],
    );
    const weights = weighing({ A: [100, 1], B: [900, 9] });

    expect(ownBoundsOf(twoStarts, named("S1"), 10, weights)).toMatchObject({
      time: 100,
      parts: ["A: 100 ms"],
      tokenParts: ["A: 100 ms"],
    });
    expect(ownBoundsOf(twoStarts, named("S2"), 10, weights)).toMatchObject({
      time: 900,
      parts: ["B: 900 ms"],
    });
  });
});
