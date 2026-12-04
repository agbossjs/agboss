import { asFixture } from "../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import {
  edgeOf,
  MAX_RESUME_SCOPES,
  readsOf,
  scopesAt,
} from "../../src/resume/resume-flow-facts.js";
import { SlotStatus } from "../../src/flow/analyse/scope.js";
import { EdgeKind, type FlowEdge } from "../../src/flow/analyse/flow-graph.js";
import type { AssembledWorkflow } from "../../src/workflow.js";

/** #1465: the scopes, reads and edges of the contract, over a hand-built analysis. */

type Held = readonly (readonly [string, SlotStatus])[];

/** A workflow whose node `n` is reached by one state per entry of `states`. */
function bundleWith(states: readonly Held[], fields: readonly unknown[] = []): AssembledWorkflow {
  const scopes = new Map([
    [
      "n",
      {
        states: new Map(
          states.map((held, index) => [
            String(index),
            { scope: new Map(held.map(([slot, status]) => [slot, { status }])) },
          ]),
        ),
      },
    ],
  ]);
  return asFixture<AssembledWorkflow>({
    graph: { analysis: { dataflow: { scopes }, fields: new Map([["n", fields]]) } },
  });
}

describe("scopesAt", () => {
  it("a node no state reaches has no scope", () => {
    const bundle = bundleWith([]);

    expect(scopesAt(bundle, "n")).toEqual({ scopes: [] });
    expect(scopesAt(bundle, "other")).toEqual({ scopes: [] });
  });

  it("a scope lists its slots sorted, with their status; an absent slot is no slot", () => {
    const bundle = bundleWith([
      [
        ["b", SlotStatus.Outdated],
        ["a", SlotStatus.Current],
        ["z", SlotStatus.Absent],
        ["c", SlotStatus.Maybe],
      ],
    ]);

    expect(scopesAt(bundle, "n")).toEqual({
      scopes: [
        [
          { slot: "a", status: "current" },
          { slot: "b", status: "outdated" },
          { slot: "c", status: "maybe" },
        ],
      ],
    });
  });

  it("two states of one scope are one scope", () => {
    const state: Held = [["a", SlotStatus.Current]];

    expect(scopesAt(bundleWith([state, state, [["a", SlotStatus.Outdated]]]), "n").scopes).toEqual([
      [{ slot: "a", status: "current" }],
      [{ slot: "a", status: "outdated" }],
    ]);
  });

  const many = (count: number): readonly Held[] =>
    Array.from({ length: count }, (_, index): Held => [
      ["s", SlotStatus.Current],
      [`only-${String(index)}`, SlotStatus.Current],
    ]);

  it("as many distinct scopes as the ceiling are kept, one more is collapsed", () => {
    const kept = scopesAt(bundleWith(many(MAX_RESUME_SCOPES)), "n");
    const collapsed = scopesAt(bundleWith(many(MAX_RESUME_SCOPES + 1)), "n");

    expect(kept.scopes).toHaveLength(MAX_RESUME_SCOPES);
    expect(kept).not.toHaveProperty("isCollapsed");
    expect(collapsed.isCollapsed).toBe(true);
    expect(collapsed.scopes).toHaveLength(1);
  });

  it("a collapsed scope: a slot every scope holds as current is current, else maybe; slots sorted", () => {
    const states: Held[] = [
      ...many(MAX_RESUME_SCOPES),
      // `s` here is outdated: no longer current everywhere
      [
        ["s", SlotStatus.Outdated],
        ["only-0", SlotStatus.Current],
      ],
    ];

    const { scopes } = scopesAt(bundleWith(states), "n");
    const [slots] = scopes;

    expect(slots?.[0]).toEqual({ slot: "only-0", status: "maybe" });
    expect(slots?.find((one) => one.slot === "s")).toEqual({ slot: "s", status: "maybe" });
    expect(slots?.map((one) => one.slot)).toEqual(
      [...(slots?.map((one) => one.slot) ?? [])].sort(),
    );
    const everywhere = scopesAt(
      bundleWith(
        Array.from({ length: MAX_RESUME_SCOPES + 1 }, (_, index): Held => [
          ["s", SlotStatus.Current],
          ["t", index % 2 === 0 ? SlotStatus.Current : SlotStatus.Maybe],
          [`only-${String(index)}`, SlotStatus.Current],
        ]),
      ),
      "n",
    ).scopes[0];
    expect(everywhere?.find((one) => one.slot === "s")).toEqual({ slot: "s", status: "current" });
    expect(everywhere?.find((one) => one.slot === "t")).toEqual({ slot: "t", status: "maybe" });
  });
});

describe("readsOf", () => {
  it("the fields of a node as reads, in order; a history field says so", () => {
    const bundle = bundleWith(
      [],
      [
        { slot: "A", isRequired: true },
        { slot: "B", isRequired: false, history: {} },
      ],
    );

    expect(readsOf(bundle, "n")).toEqual([
      { slot: "A", isRequired: true, isHistory: false },
      { slot: "B", isRequired: false, isHistory: true },
    ]);
    expect(readsOf(bundle, "unknown")).toEqual([]);
  });
});

describe("edgeOf", () => {
  const base = asFixture<FlowEdge>({ from: "a", to: "b", kind: EdgeKind.Next, writes: [] });

  it("a plain edge has only its ends, kind and writes", () => {
    expect(edgeOf(base)).toEqual({ from: "a", to: "b", kind: EdgeKind.Next, writes: [] });
    expect(Object.keys(edgeOf(base))).toEqual(["from", "to", "kind", "writes"]);
  });

  it("a join-error edge says its settled groups and its error class", () => {
    const edge = asFixture<FlowEdge>({
      ...base,
      kind: EdgeKind.JoinError,
      settled: [
        { slot: "AnswerDto", isSeveral: true, extra: 1 },
        { slot: "NoteDto", isSeveral: false },
      ],
      error: { name: "QuorumError" },
    });

    expect(edgeOf(edge)).toEqual({
      from: "a",
      to: "b",
      kind: "join-error",
      writes: [],
      settled: [
        { slot: "AnswerDto", isSeveral: true },
        { slot: "NoteDto", isSeveral: false },
      ],
      error: "QuorumError",
    });
  });

  it("a join edge with no values lists none, one without a join lists no joinWrites", () => {
    expect(edgeOf(asFixture<FlowEdge>({ ...base, join: { values: [] } }))).toHaveProperty(
      "joinWrites",
      [],
    );
    expect(edgeOf(base)).not.toHaveProperty("joinWrites");
    expect(edgeOf({ ...base, settled: [] })).toHaveProperty("settled", []);
  });
});
