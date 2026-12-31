import { describe, expect, it } from "vitest";
import type { ComponentName } from "../../../src/flow/registry.js";
import { isCommittedApart, type UndoableAction } from "../../../src/flow/analyse/compensation.js";
import {
  committing,
  enteringSidePath,
  opening,
  startingAt,
  stateKey,
} from "../../../src/flow/analyse/compensation-state.js";
import {
  CompensationFindingKind,
  MAX_STATES,
  walkCompensations,
  type CompensationFinding,
} from "../../../src/flow/analyse/compensation-walk.js";
import { EdgeKind, type FlowEdge, type FlowGraph } from "../../../src/flow/analyse/flow-graph.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { itemAt } from "../fixtures/item-at.js";

/**
 * #1756 (shard `flow-compensation`): what the compensation walk knows of an action that can be open several times, and when it
 * says that it did not see every state — on hand-built graphs. An undoable action is named by its letter, its undo is
 * `u<letter>` unless it shares one, its committer (when it has one) is `c<letter>`.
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
  sharedUndo?: string,
): ReadonlyMap<ComponentName, UndoableAction> {
  return new Map(
    actions.map((action) => {
      const committer = committers[action];
      return [
        name(action),
        {
          action: name(action),
          compensator: name(sharedUndo ?? `u${action}`),
          ...(committer === undefined ? {} : { committer: name(committer) }),
        },
      ];
    }),
  );
}

const boom = { name: "Boom" } as FlowEdge["error"];
const ERROR = { error: boom };

/** A launch at `l` of `branches`, each `[node, copies]`, joined to `to`. */
function launched(
  branches: readonly (readonly [string, number])[],
  to: string,
  extra: Readonly<Record<string, unknown>> = {},
  join: Readonly<Record<string, unknown>> = {},
): EdgeSpec {
  const launch = {
    launcher: "l",
    call: "inParallel",
    listed: branches.map(([node]) => node),
    branches: branches.map(([node, copies]) => ({ node, copies })),
    ...extra,
  };
  return ["l", to, EdgeKind.Join, { launch, join }];
}

/** A finding in short: `m>f x,y` owed on the side path after m, `f x` uncommitted; `*` marks a repeated one. */
const short = (finding: CompensationFinding): string => {
  switch (finding.kind) {
    case CompensationFindingKind.Uncompensated:
      return `${finding.sidePath.node}>${finding.finish} ${finding.missing.join(",")}${finding.isRepeated ? "*" : ""}`;
    case CompensationFindingKind.Uncommitted:
      return `${finding.finish} ${finding.action}${finding.isRepeated ? "*" : ""}`;
    case CompensationFindingKind.OutOfOrder:
      return `${finding.older}<${finding.newer}`;
  }
};

/** More states than any graph of this file has: a walk that does not end is told at once, not when the memory is full. */
const FEW_STATES = 100;

/** What the walk finds, each once however many states show it; it saw every state. */
const foundIn = (
  specs: readonly EdgeSpec[],
  undoables: ReadonlyMap<ComponentName, UndoableAction>,
  finishes: readonly string[] = ["f"],
): readonly string[] => {
  const walk = walkCompensations(graphOf(finishes, specs), undoables, FEW_STATES);
  expect(walk.isTooLarge).toBe(false);
  return [...new Set(walk.findings.map(short))];
};

/** `l` launches, `m` follows the join and fails, its side path runs `undos` and finishes. */
const joinedThenUndone = (join: EdgeSpec, ...undos: readonly string[]): readonly EdgeSpec[] => {
  const chain = [...undos, "f"];
  return [
    ["s", "l"],
    join,
    ["m", itemAt(chain, 0), EdgeKind.Error, ERROR],
    ...undos.map((undo, index): EdgeSpec => [undo, itemAt(chain, index + 1)]),
  ];
};

describe("#1756 the walk tells an action open once from one open several times", () => {
  /** `x` runs, runs again in a loop, then `m` fails. */
  const LOOP: readonly EdgeSpec[] = [
    ["s", "x"],
    ["x", "r"],
    ["r", "x"],
    ["r", "m"],
  ];

  it("a loop: one undo is not the undo of every run", () => {
    const specs: EdgeSpec[] = [...LOOP, ["m", "ux", EdgeKind.Error, ERROR], ["ux", "f"]];

    expect(foundIn(specs, undoablesOf(["x"]))).toEqual(["m>f x*"]);
  });

  it("without any undo a path with a single run shows the same: reported once, as single", () => {
    const specs: EdgeSpec[] = [...LOOP, ["m", "f", EdgeKind.Error, ERROR]];

    expect(foundIn(specs, undoablesOf(["x"]))).toEqual(["m>f x"]);
  });

  it("a second undo of it changes nothing: how many runs are open nobody knows", () => {
    const specs: EdgeSpec[] = [
      ...LOOP,
      ["m", "ux", EdgeKind.Error, ERROR],
      ["ux", "ux"],
      ["ux", "f"],
    ];

    expect(foundIn(specs, undoablesOf(["x"]))).toEqual(["m>f x*"]);
  });

  it("undone once, then committed: the committer closes every run", () => {
    const specs: EdgeSpec[] = [
      ...LOOP,
      ["m", "ux", EdgeKind.Error, ERROR],
      ["ux", "cx"],
      ["cx", "f"],
    ];

    expect(foundIn(specs, undoablesOf(["x"], { x: "cx" }))).toEqual([]);
  });

  it("undone, then run again on the way back into the flow: open once", () => {
    const specs: EdgeSpec[] = [
      ["s", "x"],
      ["x", "m"],
      ["m", "ux", EdgeKind.Error, ERROR],
      ["ux", "x"],
      ["m", "f"],
    ];

    expect(foundIn(specs, undoablesOf(["x"]))).toEqual([]);
  });

  it("undone, then run again, while the side path still owes another action: the new run is not owed (#1749)", () => {
    const specs: EdgeSpec[] = [
      ["s", "x"],
      ["x", "y"],
      ["y", "m"],
      ["m", "uy", EdgeKind.Error, ERROR],
      ["uy", "y"],
      ["m", "ux"],
      ["ux", "f"],
    ];

    expect(foundIn(specs, undoablesOf(["x", "y"]))).toEqual([]);
  });

  it("left open by an undo, then run again: open several times once more", () => {
    const specs: EdgeSpec[] = [
      ["s", "l"],
      launched([["x", 2]], "ux"),
      ["ux", "x"],
      ["x", "m"],
      ["m", "g", EdgeKind.Error, ERROR],
    ];

    expect(foundIn(specs, undoablesOf(["x"]), ["g"])).toEqual(["m>g x*"]);
  });

  it("a side path entered after an undo that left a run open owes it, after what is open", () => {
    const specs: EdgeSpec[] = [
      ["s", "l"],
      launched([["x", 2]], "ux"),
      ["ux", "y"],
      ["y", "m"],
      ["m", "f", EdgeKind.Error, ERROR],
    ];

    const { findings } = walkCompensations(graphOf(["f"], specs), undoablesOf(["x", "y"]));

    expect(findings.map(short)).toEqual(["m>f y", "m>f x*"]);
    expect(findings[0]).toMatchObject({ sidePath: { owed: ["y", "x"] } });
  });

  it("a repeated one the finish owes to its committer says so too", () => {
    const specs: EdgeSpec[] = [["s", "l"], launched([["x", 2]], "m"), ["m", "f"]];

    expect(foundIn(specs, undoablesOf(["x"], { x: "cx" }))).toEqual(["f x*"]);
  });

  it("an uncommitted action one path shows single and another repeated is reported once, as single", () => {
    const specs: EdgeSpec[] = [...LOOP, ["m", "f"]];

    expect(foundIn(specs, undoablesOf(["x"], { x: "cx" }))).toEqual(["f x"]);
  });

  it("the older action left open by its early undo and then committed: the newer one was still undone too late", () => {
    const specs: EdgeSpec[] = [
      ["s", "l"],
      launched([["x", 2]], "y"),
      ["y", "ux"],
      ["ux", "cx"],
      ["cx", "uy"],
      ["uy", "f"],
    ];

    expect(foundIn(specs, undoablesOf(["x", "y"], { x: "cx" }))).toEqual(["x<y"]);
  });
});

describe("#1756 what a join can open several times", () => {
  it("copies of one branch; a single copy is open once", () => {
    const undoables = undoablesOf(["x"]);

    expect(foundIn(joinedThenUndone(launched([["x", 2]], "m"), "ux"), undoables)).toEqual([
      "m>f x*",
    ]);
    expect(foundIn(joinedThenUndone(launched([["x", 1]], "m"), "ux"), undoables)).toEqual([]);
  });

  it("only the branch that has copies", () => {
    const join = launched(
      [
        ["x", 1],
        ["y", 2],
      ],
      "m",
    );

    expect(foundIn(joinedThenUndone(join, "uy", "ux"), undoablesOf(["x", "y"]))).toEqual([
      "m>f y*",
    ]);
  });

  it("the items of a list, however few are taken", () => {
    const join = launched([["x", 1]], "m", { items: {}, takeFirst: 1 });

    expect(foundIn(joinedThenUndone(join, "ux"), undoablesOf(["x"]))).toEqual(["m>f x*"]);
  });

  it("two branches with one undo action and another committer: nobody knows whose run it undid", () => {
    const join = launched(
      [
        ["x", 1],
        ["y", 1],
      ],
      "m",
    );
    const undoables = undoablesOf(["x", "y"], { x: "cx" }, "u");

    expect(foundIn(joinedThenUndone(join, "u", "u"), undoables)).toEqual(["m>f y,x*"]);
  });

  it("two branches with one undo action and no committer are undone by two visits", () => {
    const join = launched(
      [
        ["x", 1],
        ["y", 1],
      ],
      "m",
    );

    // the path with a single visit owes the other branch, open once; the one with two visits owes nothing
    expect(foundIn(joinedThenUndone(join, "u", "u"), undoablesOf(["x", "y"], {}, "u"))).toEqual([
      "m>f x",
    ]);
  });

  it("a branch outside the group of the join edge does not count", () => {
    const join = launched(
      [
        ["x", 1],
        ["y", 1],
      ],
      "m",
      {},
      { group: { targets: ["x"] } },
    );

    expect(foundIn(joinedThenUndone(join, "u"), undoablesOf(["x", "y"], { y: "cy" }, "u"))).toEqual(
      [],
    );
  });

  it("an undo shared with an action it may have left open does not surely close the newer one", () => {
    const specs: EdgeSpec[] = [
      ["s", "l"],
      launched([["x", 2]], "u"),
      ["u", "y"],
      ["y", "m"],
      ["m", "u", EdgeKind.Error, ERROR],
      ["u", "f"],
    ];

    expect(foundIn(specs, undoablesOf(["x", "y"], {}, "u"))).toEqual(["m>f y,x*"]);
  });
});

describe("#1756 the walk says when it did not see every state", () => {
  const LINE: readonly EdgeSpec[] = [
    ["s", "x"],
    ["x", "f"],
  ];

  it("as many states as the limit and none left: not too large; one more: too large", () => {
    const graph = graphOf(["f"], LINE);

    expect(walkCompensations(graph, undoablesOf(["x"]), 3).isTooLarge).toBe(false);
    expect(walkCompensations(graph, undoablesOf(["x"]), 2).isTooLarge).toBe(true);
  });

  it("a state seen before does not pass the limit", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "p"],
        ["s", "q"],
        ["p", "f"],
        ["q", "f"],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x"]), 4).isTooLarge).toBe(false);
  });

  it("the default limit is 20,000 states", () => {
    /** The start, `width` nodes beside each other, the finish: `width + 2` states. */
    const star = (width: number): FlowGraph =>
      graphOf(
        ["f"],
        Array.from({ length: width }, (_, index): readonly EdgeSpec[] => [
          ["s", `n${String(index)}`],
          [`n${String(index)}`, "f"],
        ]).flat(),
      );

    expect(MAX_STATES).toBe(20_000);
    expect(walkCompensations(star(19_998), new Map()).isTooLarge).toBe(false);
    expect(walkCompensations(star(19_999), new Map()).isTooLarge).toBe(true);
  });

  it("the same side path entered on every lap is kept once: the walk ends", () => {
    const graph = graphOf(
      ["f"],
      [
        ["s", "x"],
        ["x", "m"],
        ["m", "r", EdgeKind.Error, ERROR],
        ["r", "m"],
        ["r", "ux"],
        ["ux", "f"],
      ],
    );

    expect(walkCompensations(graph, undoablesOf(["x"]), 10)).toMatchObject({
      findings: [],
      isTooLarge: false,
    });
  });

  it("two side paths of one loop are both kept, in one state whichever came first", () => {
    const specs: EdgeSpec[] = [
      ["s", "x"],
      ["x", "m"],
      ["m", "n"],
      ["m", "n", EdgeKind.Error, ERROR],
      ["n", "m", EdgeKind.Error, ERROR],
      ["n", "f"],
    ];

    expect(foundIn(specs, undoablesOf(["x"]))).toEqual(
      expect.arrayContaining(["m>f x", "n>f x"]) as string[],
    );
    expect(walkCompensations(graphOf(["f"], specs), undoablesOf(["x"]), 13).isTooLarge).toBe(false);
  });

  it("the same side path with another debt is a second entry", () => {
    const specs: EdgeSpec[] = [
      ["s", "x"],
      ["x", "m"],
      ["m", "y", EdgeKind.Error, ERROR],
      ["y", "m"],
      ["m", "f", EdgeKind.Error, ERROR],
    ];

    const { findings } = walkCompensations(graphOf(["f"], specs), undoablesOf(["x", "y"]));

    const owed = findings.flatMap((finding) =>
      finding.kind === CompensationFindingKind.Uncompensated ? [finding.sidePath.owed] : [],
    );
    expect(owed).toContainEqual(["x"]);
    expect(owed).toContainEqual(["y", "x"]);
  });
});

describe("compensation state, deduplication, and committer separation units", () => {
  it("isCommittedApart rejects the action itself and its undo action", () => {
    expect(
      isCommittedApart({ action: name("a"), compensator: name("u"), committer: name("a") }),
    ).toBe(false);
    expect(
      isCommittedApart({ action: name("a"), compensator: name("u"), committer: name("u") }),
    ).toBe(false);
    expect(
      isCommittedApart({ action: name("a"), compensator: name("u"), committer: name("c") }),
    ).toBe(true);
    expect(isCommittedApart({ action: name("a"), compensator: name("u") })).toBe(true);
  });

  it("startingAt has empty several, enteringSidePath skips empty owed, sorting normalizes several, and committing drops emptied side paths", () => {
    const start = startingAt(name("s"));
    expect(start.several).toEqual([]);
    expect(enteringSidePath(start, "empty")).toBe(start);

    const u = undoablesOf(["a", "b"], { a: "ca" });
    const ab = opening(
      opening(opening(opening(start, name("a"), u), name("a"), u), name("b"), u),
      name("b"),
      u,
    );
    const ba = opening(
      opening(opening(opening(start, name("b"), u), name("b"), u), name("a"), u),
      name("a"),
      u,
    );
    expect(ab.several).toEqual(["a", "b"]);
    expect(ba.several).toEqual(["a", "b"]);
    expect(stateKey({ ...ab, node: name("n"), open: [] })).toBe(
      stateKey({ ...ba, node: name("n"), open: [] }),
    );

    const owedA = enteringSidePath(opening(start, name("a"), u), "after-a");
    expect(owedA.sidePaths).toHaveLength(1);
    const committed = committing({ ...owedA, node: name("ca") }, u);
    expect(committed.sidePaths).toEqual([]);
  });

  it("missing excludes actions undone before the finish", () => {
    const findings = walkCompensations(
      graphOf(
        ["f"],
        [
          ["s", "x"],
          ["x", "y"],
          ["y", "m"],
          ["m", "ux", EdgeKind.Error, ERROR],
          ["ux", "f"],
        ],
      ),
      undoablesOf(["x", "y"]),
    ).findings;
    const uncomp = findings.find((f) => f.kind === CompensationFindingKind.Uncompensated);
    expect(uncomp).toMatchObject({ missing: ["y"] });
  });

  it("withoutDoubled keeps distinct side-path labels, distinct finishes, and OutOfOrder findings", () => {
    const findings = walkCompensations(
      graphOf(
        ["f1", "f2"],
        [
          ["s", "x"],
          ["x", "m1"],
          ["m1", "f1", EdgeKind.Error, ERROR],
          ["s", "l"],
          launched([["x", 2]], "m2"),
          ["m2", "f1", EdgeKind.Error, ERROR],
          ["s", "y"],
          ["y", "f1"],
          ["s", "ly"],
          [
            "ly",
            "f2",
            EdgeKind.Join,
            {
              launch: {
                launcher: "ly",
                call: "inParallel",
                listed: ["y"],
                branches: [{ node: "y", copies: 2 }],
              },
              join: {},
            },
          ],
          ["s", "a"],
          ["a", "b"],
          ["b", "ua"],
          ["ua", "ub"],
          ["ub", "f1"],
        ],
      ),
      undoablesOf(["x", "y", "a", "b"], { y: "cy" }),
    ).findings;
    const labels = findings
      .filter((f) => f.kind === CompensationFindingKind.Uncompensated)
      .map((f) => `${f.sidePath.node}:${String(f.isRepeated)}`);
    expect(labels).toContain("m1:false");
    expect(labels).toContain("m2:true");
    expect(findings.filter((f) => f.kind === CompensationFindingKind.OutOfOrder)).toHaveLength(1);
    const uncomm = findings
      .filter((f) => f.kind === CompensationFindingKind.Uncommitted)
      .map((f) => `${f.finish}:${String(f.isRepeated)}`);
    expect(uncomm).toContain("f1:false");
    expect(uncomm).toContain("f2:true");
  });

  it("does not mark two join branches repeated when they have different compensators and committers", () => {
    const findings = foundIn(
      joinedThenUndone(
        launched(
          [
            ["x", 1],
            ["y", 1],
          ],
          "m",
        ),
      ),
      undoablesOf(["x", "y"], { x: "cx", y: "cy" }),
    );
    expect(findings).toEqual(["m>f y,x"]);
  });
});
