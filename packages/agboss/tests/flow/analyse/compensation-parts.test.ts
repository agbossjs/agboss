import { describe, expect, it } from "vitest";
import type { UndoableAction } from "../../../src/flow/analyse/compensation.js";
import {
  checkCompensations,
  LIMITS,
  walkParts,
  type CompensationCheck,
} from "../../../src/flow/analyse/compensation-parts.js";
import {
  CompensationFindingKind,
  MAX_STATES,
  type CompensationFinding,
} from "../../../src/flow/analyse/compensation-walk.js";
import { EdgeKind, type FlowGraph } from "../../../src/flow/analyse/flow-graph.js";
import { tooLargeViolation } from "../../../src/flow/analyse/rules/compensation-findings.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";

/**
 * #1749 (shard `flow-compensation`): a flow too large for one walk is walked in parts, one for each undo action and one for each
 * two of them. An action is a letter; its undo is `u<letter>` unless it is given.
 */

const name = (text: string): ComponentName => text as ComponentName;

/** `a b` is a next edge, `a !b` the `.onError` of `a`. */
function graphOf(...edges: readonly string[]): FlowGraph {
  const parsed = edges.map((edge) => {
    const [from = "", to = ""] = edge.split(" ");
    const isError = to.startsWith("!");
    return {
      from: name(from),
      to: name(to.replace("!", "")),
      kind: isError ? EdgeKind.Error : EdgeKind.Next,
      writes: [],
      ...(isError ? { error: { name: "Boom" } } : {}),
    };
  });
  const kindOf = (node: ComponentName): ComponentKind =>
    node === name("f") ? ComponentKind.WorkflowFinish : ComponentKind.Action;
  const nodes = new Map(
    parsed
      .flatMap(({ from, to }) => [from, to])
      .map((node) => [node, { name: node, kind: kindOf(node) }]),
  );
  return { nodes, edges: parsed, starts: [name("s")] } as never;
}

type Undos = Readonly<Record<string, { readonly undo?: string; readonly committer?: string }>>;

const undoablesOf = (undos: Undos): ReadonlyMap<ComponentName, UndoableAction> =>
  new Map(
    Object.entries(undos).map(([action, { undo = `u${action}`, committer }]) => [
      name(action),
      {
        action: name(action),
        compensator: name(undo),
        ...(committer === undefined ? {} : { committer: name(committer) }),
      },
    ]),
  );

const short = (finding: CompensationFinding): string => {
  switch (finding.kind) {
    case CompensationFindingKind.Uncompensated:
      return `${finding.sidePath.node} owes ${finding.missing.join(",")}`;
    case CompensationFindingKind.Uncommitted:
      return `uncommitted ${finding.action}`;
    case CompensationFindingKind.OutOfOrder:
      return `${finding.older} before ${finding.newer}`;
  }
};

const sharingOf = ({
  sharing,
}: CompensationCheck): readonly (readonly [string, readonly string[]])[] =>
  [...sharing].map(([undo, group]) => [undo, [...group.keys()]]);

/** `x`, `y`, `z` run, `m` fails with none undone, or `x` is undone before `y`. */
const LINE = graphOf("s x", "x y", "y z", "z m", "m !f", "m ux", "ux uy", "uy f");

describe("#1749 the parts of a flow", () => {
  it("each undo action's part says what it leaves open, each two parts what is undone out of order", () => {
    const check = walkParts(LINE, undoablesOf({ x: {}, y: {}, z: { committer: "cz" } }));

    expect(check.findings.map(short)).toEqual([
      "m owes x",
      "m owes y",
      "m owes z",
      "uncommitted z",
      "x before y",
    ]);
    expect(check).toMatchObject({ isTooLarge: false, sharing: new Map() });
  });

  it("actions with one undo action are one part", () => {
    const shared = undoablesOf({ x: { undo: "u" }, y: { undo: "u" } });

    expect(walkParts(LINE, shared).findings.map(short)).toEqual(["m owes y,x"]);
  });

  it("an undo action that is no node of the graph is undone nowhere: no walk for its order", () => {
    // s, x, y, z, m, ux, uy and f twice, open or owed: 8 states for x and 8 for y, none for both together
    const { isTooLarge } = walkParts(graphOf("s x", "x y", "y f"), undoablesOf({ x: {}, y: {} }), {
      each: 4,
      total: 8,
    });

    expect(isTooLarge).toBe(false);
  });
});

describe("#1749 the limits of the parts", () => {
  /** x and y in either order, once or in turns, then z: the states of x and y grow, those of z do not. */
  const TURNS = graphOf("s x", "s y", "s z", "x y", "y x", "x z", "y z", "z m", "m !f", "m f");
  const SHARED = undoablesOf({ x: { undo: "u" }, y: { undo: "u" }, z: {} });
  const Z_ALONE = walkParts(TURNS, undoablesOf({ z: {} }), { each: 100, total: 100 });

  it("the defaults: 20,000 states for one walk, three million for all parts of a flow", () => {
    expect(LIMITS).toEqual({ each: MAX_STATES, total: 3_000_000 });
  });

  it("a part that reaches the limit of one walk is named by its undo action; the others are answered", () => {
    const check = walkParts(TURNS, SHARED, { each: 9, total: 1_000 });

    expect(check.isTooLarge).toBe(true);
    expect(sharingOf(check)).toEqual([["u", ["x", "y"]]]);
    expect(Z_ALONE.findings.map(short)).toEqual(["m owes z"]);
    expect(check.findings.map(short)).toContain("m owes z");
  });

  it("without a shared undo action nobody is named", () => {
    const check = walkParts(LINE, undoablesOf({ x: {}, y: {} }), { each: 3, total: 1_000 });

    expect(check.isTooLarge).toBe(true);
    expect(sharingOf(check)).toEqual([]);
  });

  it("the total holds over all parts, and a group that only met the total is not named", () => {
    const enough = walkParts(TURNS, SHARED, { each: 1_000, total: 1_000 });
    const tooFew = walkParts(TURNS, SHARED, { each: 1_000, total: 9 });

    expect(enough.isTooLarge).toBe(false);
    expect(tooFew.isTooLarge).toBe(true);
    expect(sharingOf(tooFew)).toEqual([]);
  });
});

describe("#1749 a flow that one walk can follow is not walked in parts", () => {
  it("its findings are those of the one walk: a side path names all it owes in one finding", () => {
    const check = checkCompensations(LINE, undoablesOf({ x: {}, y: {}, z: {} }));

    expect(check.findings.map(short)).toEqual(["m owes z,y,x", "x before y"]);
    expect(check).toMatchObject({ isTooLarge: false, sharing: new Map() });
  });
});

describe("#1756 [flow.analysis-too-large] of the undo", () => {
  const undoables = undoablesOf({ x: { undo: "u" }, y: { undo: "u" }, z: {} });
  const WAYS =
    "ommit a group of them earlier with committedBy, let an action decide inside itself instead of a router that skips it, or move a group into a child workflow";

  it("names the actions that share an undo action, not the others", () => {
    const sharing = new Map([[name("u"), undoablesOf({ x: { undo: "u" }, y: { undo: "u" } })]]);

    expect(tooLargeViolation(undoables, sharing)).toMatchObject({
      nodes: ["x", "y"],
      message: `the undo of its actions cannot be checked — more than 20000 combinations of open actions that share one undo action: u (compensates x, y). Give each an undo action of its own, c${WAYS}`,
    });
  });

  it("names every action when none shares: five of them, then the number of the rest", () => {
    const six = undoablesOf({ a: {}, b: {}, c: {}, d: {}, e: {}, g: {} });

    expect(tooLargeViolation(undoables, new Map())).toMatchObject({
      nodes: ["x", "y", "z"],
      message: `the undo of its actions cannot be checked — more than 20000 combinations of open actions (x, y, z). C${WAYS}`,
    });
    expect(tooLargeViolation(six, new Map()).message).toContain("(a, b, c, d, e, … 1 more)");
  });
});
