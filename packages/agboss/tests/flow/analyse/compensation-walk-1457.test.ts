import { describe, expect, it } from "vitest";
import type { ComponentName } from "../../../src/flow/registry.js";
import type { UndoableAction } from "../../../src/flow/analyse/compensation.js";
import {
  CompensationFindingKind,
  walkCompensations,
} from "../../../src/flow/analyse/compensation-walk.js";
import { EdgeKind, type FlowEdge, type FlowGraph } from "../../../src/flow/analyse/flow-graph.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";

/**
 * #1457 (shard `flow-compensation`): the compensation walk on hand-built graphs — each case builds the paths that a
 * part of the walk's state tells apart, so a walk that forgets that part loses or repeats a finding.
 * Every undoable action is named by its letter, its undo is `u<letter>`, its committer (when it has one) is `c<letter>`.
 */

const name = (text: string): ComponentName => text as ComponentName;

/** `[from, to]` is a next edge; a third item is the edge's kind, a fourth what else it carries. */
type EdgeSpec = readonly [string, string, EdgeKind?, Readonly<Record<string, unknown>>?];

function graphOf(finishes: readonly string[], specs: readonly EdgeSpec[]): FlowGraph {
  const names = new Set<string>(["s", ...finishes]);
  for (const [from, to] of specs) {
    names.add(from);
    names.add(to);
  }
  const nodes = new Map(
    [...names].map((node) => [
      name(node),
      {
        name: name(node),
        kind: finishes.includes(node) ? ComponentKind.WorkflowFinish : ComponentKind.Action,
      },
    ]),
  );
  const edges = specs.map(([from, to, kind = EdgeKind.Next, extra = {}]) => ({
    from: name(from),
    to: name(to),
    kind,
    writes: [],
    ...extra,
  }));
  return { nodes, edges, starts: [name("s")] } as never;
}

function undoablesOf(
  actions: readonly string[],
  committers: Readonly<Record<string, string>> = {},
): ReadonlyMap<ComponentName, UndoableAction> {
  return new Map(
    actions.map((action) => {
      const committer = committers[action];
      return [
        name(action),
        {
          action: name(action),
          compensator: name(`u${action}`),
          ...(committer === undefined ? {} : { committer: name(committer) }),
        },
      ];
    }),
  );
}

const boom = { name: "Boom" } as FlowEdge["error"];
const path = (...nodes: string[]): ComponentName[] => nodes.map(name);

describe("#1457 the compensation walk keeps what tells two paths apart", () => {
  it("two side paths that reach one finish with the same actions open are two findings", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["x", "m1"],
        ["x", "m2"],
        ["m1", "f", EdgeKind.Error, { error: boom }],
        ["m2", "f", EdgeKind.Error, { error: boom }],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x"])).findings).toEqual([
      {
        kind: CompensationFindingKind.Uncompensated,
        sidePath: { label: ".onError(Boom, …) side path after m1", node: "m1", owed: ["x"] },
        finish: "f",
        isRepeated: false,
        missing: ["x"],
      },
      {
        kind: CompensationFindingKind.Uncompensated,
        sidePath: { label: ".onError(Boom, …) side path after m2", node: "m2", owed: ["x"] },
        finish: "f",
        isRepeated: false,
        missing: ["x"],
      },
    ]);
  });

  it("a path that undid the older action first is told from one that did not, at the same node and open set", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["x", "y"],
        ["y", "ux"],
        ["ux", "m"],
        ["s", "y"],
        ["y", "m"],
        ["m", "uy"],
        ["uy", "f"],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x", "y"])).findings).toEqual([
      {
        kind: CompensationFindingKind.OutOfOrder,
        older: "x",
        newer: "y",
        path: path("s", "x", "y", "ux", "m", "uy"),
      },
    ]);
  });

  it("two early undos reached in either order are one state: no finding twice", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["x", "y"],
        ["y", "z"],
        ["z", "ux"],
        ["ux", "uy"],
        ["z", "uy"],
        ["uy", "ux"],
        ["uy", "m"],
        ["ux", "m"],
        ["m", "uz"],
        ["uz", "f"],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x", "y", "z"])).findings).toMatchInlineSnapshot(`
      [
        {
          "kind": "out-of-order",
          "newer": "y",
          "older": "x",
          "path": [
            "s",
            "x",
            "y",
            "z",
            "ux",
            "uy",
          ],
        },
        {
          "kind": "out-of-order",
          "newer": "z",
          "older": "x",
          "path": [
            "s",
            "x",
            "y",
            "z",
            "ux",
            "m",
            "uz",
          ],
        },
        {
          "kind": "out-of-order",
          "newer": "z",
          "older": "y",
          "path": [
            "s",
            "x",
            "y",
            "z",
            "uy",
            "m",
            "uz",
          ],
        },
        {
          "kind": "out-of-order",
          "newer": "z",
          "older": "x",
          "path": [
            "s",
            "x",
            "y",
            "z",
            "ux",
            "uy",
            "m",
            "uz",
          ],
        },
        {
          "kind": "out-of-order",
          "newer": "z",
          "older": "y",
          "path": [
            "s",
            "x",
            "y",
            "z",
            "ux",
            "uy",
            "m",
            "uz",
          ],
        },
      ]
    `);
  });

  it("two paths that undid different older actions are two states, though as many early undos", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["s", "w"],
        ["x", "y"],
        ["w", "y"],
        ["y", "z"],
        ["z", "ux"],
        ["z", "uw"],
        ["ux", "m"],
        ["uw", "m"],
        ["m", "uy"],
        ["uy", "f"],
      ],
    );

    const found = walkCompensations(graph, undoablesOf(["x", "w", "y", "z"])).findings;

    expect(
      found.filter((finding) => finding.kind === CompensationFindingKind.OutOfOrder),
    ).toMatchObject([
      { older: "x", newer: "y" },
      { older: "w", newer: "y" },
    ]);
  });

  it("a walk that starts with no early undo: an action named t is undone once, in order", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "t"],
        ["t", "ut"],
        ["ut", "f"],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["t"])).findings).toEqual([]);
  });

  it("an early undo is forgotten when the newer action is committed: a run of it again is no early undo", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["x", "y"],
        ["y", "ux"],
        ["ux", "cy"],
        ["cy", "y"],
        ["y", "uy"],
        ["uy", "f"],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x", "y"], { y: "cy" })).findings).toEqual([]);
  });

  it("an early undo is forgotten when the older action is committed", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["x", "y"],
        ["x", "cx"],
        ["y", "ux"],
        ["ux", "x"],
        ["cx", "uy"],
        ["uy", "f"],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x", "y"], { x: "cx" })).findings).toEqual([]);
  });

  it("each undone older action is named once for the newer one it ran before", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["x", "y"],
        ["y", "z"],
        ["z", "ux"],
        ["ux", "uy"],
        ["uy", "uz"],
        ["uz", "f"],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x", "y", "z"])).findings).toEqual([
      {
        kind: CompensationFindingKind.OutOfOrder,
        older: "x",
        newer: "y",
        path: path("s", "x", "y", "z", "ux", "uy"),
      },
      {
        kind: CompensationFindingKind.OutOfOrder,
        older: "x",
        newer: "z",
        path: path("s", "x", "y", "z", "ux", "uy", "uz"),
      },
      {
        kind: CompensationFindingKind.OutOfOrder,
        older: "y",
        newer: "z",
        path: path("s", "x", "y", "z", "ux", "uy", "uz"),
      },
    ]);
  });

  it("a side path whose actions were all undone owes nothing when an action of the same name is opened again", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["x", "m"],
        ["x", "f"],
        ["m", "ux", EdgeKind.Error, { error: boom }],
        ["ux", "x"],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x"])).findings).toEqual([]);
  });

  it("an action opened again is open once, newest", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["x", "x"],
        ["x", "f"],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x"], { x: "cx" })).findings).toEqual([
      {
        kind: CompensationFindingKind.Uncommitted,
        action: "x",
        finish: "f",
        isRepeated: false,
        path: path("s", "x", "f"),
      },
    ]);
  });

  it("an error with nothing open owes nothing", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "m"],
        ["m", "f", EdgeKind.Error, { error: boom }],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x"])).findings).toEqual([]);
  });

  it("a launch edge is no path: its branches are walked from the join", () => {
    const launch = { launcher: "x", call: "inParallel", listed: ["b"], branches: [{ node: "b" }] };
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["x", "b", EdgeKind.Launch, { launch }],
        ["b", "f"],
        ["x", "cx", EdgeKind.Join, { launch, join: {} }],
        ["cx", "f"],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x"], { x: "cx" })).findings).toEqual([]);
  });

  it("a join edge opens the undoable branches, a group of them only its targets; a join error names the join", () => {
    const launch = {
      launcher: "l",
      call: "inParallel",
      listed: ["x", "y"],
      branches: [{ node: "x" }, { node: "y" }],
    };
    const group = { targets: ["x"] };
    const graph = graphOf(
      ["f", "g"],
      [
        ["s", "l"],
        ["l", "x", EdgeKind.Launch, { launch }],
        ["l", "y", EdgeKind.Launch, { launch }],
        ["l", "f", EdgeKind.Join, { launch, join: { group } }],
        ["l", "g", EdgeKind.JoinError, { launch, error: boom }],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x", "y"])).findings).toEqual([]);
    const joined = graphOf(
      ["f"],
      [
        ["s", "l"],
        ["l", "x", EdgeKind.Launch, { launch }],
        ["l", "y", EdgeKind.Launch, { launch }],
        ["l", "m", EdgeKind.Join, { launch, join: { group } }],
        ["m", "f", EdgeKind.Error, { error: boom }],
      ],
    );
    expect(walkCompensations(joined, undoablesOf(["x", "y"])).findings).toEqual([
      {
        kind: CompensationFindingKind.Uncompensated,
        sidePath: { label: ".onError(Boom, …) side path after m", node: "m", owed: ["x"] },
        finish: "f",
        isRepeated: false,
        missing: ["x"],
      },
    ]);
  });

  it("the walk stops at the state limit: what it found before is reported", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["x", "f"],
      ],
    );
    const undoables = undoablesOf(["x"], { x: "cx" });

    expect(walkCompensations(graph, undoables, 3).findings).toHaveLength(1);
    expect(walkCompensations(graph, undoables, 2).findings).toEqual([]);
  });
});
