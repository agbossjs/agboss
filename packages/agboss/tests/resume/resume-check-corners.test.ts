import { describe, expect, it } from "vitest";
import { ResumeProblemCode } from "../../src/resume/resume-problems.js";
import { restingProblems } from "../../src/resume/resume-relation.js";
import {
  SeenStatus,
  SNAPSHOT_FORMAT_VERSION,
  type ResumeNode,
  type ResumeSnapshot,
  type WorkflowResumeContract,
} from "../../src/resume/resume-snapshot.js";

type Schema = WorkflowResumeContract["schemas"][string];

/** A value that is no schema (a list, `true`, `null`, a string) where the contract holds one: the hand-built old or new contract of a test. */
const asSchema = (value: unknown): Schema => JSON.parse(JSON.stringify(value)) as Schema;

/** #1465: the corners of the relation's checks that the contract cases of a channel do not reach. */

const node = (over: Partial<ResumeNode> = {}): ResumeNode => ({
  kind: "step",
  reads: [],
  scopes: [],
  ...over,
});

const flow = (over: Partial<WorkflowResumeContract> = {}): WorkflowResumeContract => ({
  starts: ["a"],
  nodes: { a: node(), b: node(), c: node() },
  edges: [
    { from: "a", to: "b", kind: "next", writes: [] },
    { from: "b", to: "c", kind: "next", writes: [] },
  ],
  schemas: {},
  launches: [],
  errorHandlers: [],
  contexts: { tenant: {}, execution: {} },
  limits: { maxSteps: 10 },
  piiHandedDown: "",
  fileProcessors: {},
  ...over,
});

const snapshot = (workflows: Record<string, WorkflowResumeContract>): ResumeSnapshot => ({
  snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
  application: "shop",
  workflows,
});

const lines = (
  old: Partial<WorkflowResumeContract>,
  next: Partial<WorkflowResumeContract>,
  at = "b",
): string[] =>
  restingProblems(snapshot({ w: flow(old) }), snapshot({ w: flow(next) }), {
    workflow: "w",
    node: at,
  }).map((one) => `${one.code} ${one.node}: ${one.message}`);

const object = (required: string[], properties: Record<string, unknown>) => ({
  type: "object",
  required,
  properties,
});
const text = { type: "string" };
const number = { type: "number" };

describe("the resting point in the relation", () => {
  it("a point the old snapshot does not have is no problem, whichever part of it is missing", () => {
    const old = snapshot({ w: flow() });
    const next = snapshot({ w: flow({ nodes: { a: node() } }) });

    expect(restingProblems(old, next, { workflow: "nobody", node: "b" })).toEqual([]);
    expect(restingProblems(old, next, { workflow: "w", node: "nobody" })).toEqual([]);
    expect(restingProblems(old, next, { workflow: "w", node: "b" })).toHaveLength(1);
  });

  it("the root of a tree: its workflow-wide changes count once for a pause inside a child, none when it is the child itself", () => {
    const changed = { contexts: { tenant: object(["t"], { t: number }), execution: {} } };
    const was = { contexts: { tenant: object(["t"], { t: text }), execution: {} } };
    const old = snapshot({ child: flow(), root: flow(was) });
    const next = snapshot({ child: flow(), root: flow(changed) });
    const at = { workflow: "child", node: "b" };

    expect(restingProblems(old, next, at)).toEqual([]);
    expect(restingProblems(old, next, at, "root").map((one) => one.code)).toEqual([
      "resume.incompatible-context",
    ]);
    expect(restingProblems(old, next, at, "root")[0]?.workflow).toBe("root");
    expect(restingProblems(old, next, at, "child")).toEqual([]);
    expect(restingProblems(old, next, at, "ghost")).toEqual([]);
    // no root is no workflow, not the one a text of `undefined` names
    const odd = snapshot({ child: flow(), undefined: flow() });
    const oddNext = snapshot({ child: flow(), undefined: flow({ piiHandedDown: "x" }) });
    expect(restingProblems(odd, oddNext, at)).toEqual([]);
    // the root's own pause: its changes are the workflow's own, told once
    const own = restingProblems(old, next, { workflow: "root", node: "b" }, "root");
    expect(own.filter((one) => one.code === ResumeProblemCode.IncompatibleContext)).toHaveLength(1);
  });

  it("the root's checks read no node: a root that dropped the resting node's name is no problem of its own", () => {
    const old = snapshot({ child: flow(), root: flow({ piiHandedDown: "x" }) });
    const next = snapshot({ child: flow(), root: flow({ piiHandedDown: "y", nodes: {} }) });

    expect(
      restingProblems(old, next, { workflow: "child", node: "b" }, "root").map((one) => one.code),
    ).toEqual(["resume.pii-policy-changed"]);
  });
});

describe("channel 1 corners", () => {
  const holding = (slot: string, status = SeenStatus.Current) =>
    node({ scopes: [[{ slot, status }]] });

  it("a value the checkpoint holds that no node from the resting point reads is no problem, whatever its DTO became", () => {
    const old = { nodes: { a: node(), b: holding("Kept"), c: node() }, schemas: { Kept: text } };
    const next = { schemas: { Kept: number } };

    expect(lines(old, { ...next, nodes: old.nodes })).toEqual([]);
    const reading = {
      nodes: {
        a: node(),
        b: holding("Kept"),
        c: node({ reads: [{ slot: "Kept", isRequired: true, isHistory: false }] }),
      },
    };
    expect(lines(old, { ...next, ...reading })).toHaveLength(1);
  });

  it("an answer that the new node gives no more says what it answers with now, or nothing", () => {
    const answering = (answer: string[] | undefined) => ({
      nodes: { a: node(), b: node({ kind: "external-task", answer }), c: node() },
    });

    expect(lines(answering(["Old"]), answering(undefined))).toEqual([
      "resume.incompatible-answer b: Old is no longer an answer of b (it answers with nothing)",
    ]);
    expect(lines(answering(["Old"]), answering(["Other", "Third"]))).toEqual([
      "resume.incompatible-answer b: Old is no longer an answer of b (it answers with Other, Third)",
    ]);
  });

  it("a required field of the old answer that the new DTO lacks, whether it has no properties at all", () => {
    const answering = { nodes: { a: node(), b: node({ kind: "external-task", answer: ["A"] }) } };
    const dto = (schema: unknown) => ({ ...answering, schemas: { A: asSchema(schema) } });

    const bare = lines(dto(object(["note"], { note: text })), dto({ type: "object" }));
    expect(bare.some((line) => line.includes("note is a required field"))).toBe(true);
    expect(
      lines(dto(object(["note"], { note: text })), dto(object([], { other: text }))).some((line) =>
        line.includes("A: note is a required field of the answer that the new DTO no longer has"),
      ),
    ).toBe(true);
    // a schema that is no object (a list) says nothing of fields
    const list = lines(dto(object(["note"], { note: text })), dto([]));
    expect(list.some((line) => line.includes("required field"))).toBe(false);
    // nor does one that is no object at all: a boolean schema, none, or a text
    for (const odd of [true, null, "string"])
      expect(
        lines(dto(object(["note"], { note: text })), dto(odd)).some((line) =>
          line.includes("required field"),
        ),
      ).toBe(false);
    expect(
      lines(dto(text), dto(object(["note"], { note: text }))).some((line) =>
        line.includes("required field"),
      ),
    ).toBe(false);
  });

  it("an open undo: reads that the entries do not hold, and a node of the old build with none", () => {
    const undone = (compensator: string, committer: string | undefined, reads: string[]) => ({
      nodes: {
        a: node({
          kind: "action",
          undo: { compensator, ...(committer === undefined ? {} : { committer }), reads },
        }),
        b: node(),
        c: node(),
      },
    });

    expect(lines(undone("undo", undefined, []), undone("undo", undefined, ["Slot"]))).toEqual([
      "resume.incompatible-compensation b: a: undo reads Slot, which the open entries do not hold (they hold nothing)",
    ]);
    expect(
      lines(undone("undo", undefined, ["X", "Y"]), undone("undo", undefined, ["X", "Y", "Z"])),
    ).toEqual([
      "resume.incompatible-compensation b: a: undo reads Z, which the open entries do not hold (they hold X, Y)",
    ]);
    // gone from the new build altogether
    expect(lines(undone("undo", undefined, []), { nodes: { b: node(), c: node() } })).toEqual([
      "resume.incompatible-compensation b: a: no longer declares an undo, and an open entry of it may wait",
    ]);
    expect(lines(undone("undo", undefined, []), undone("undo", undefined, []))).toEqual([]);
  });

  it("a plain node before the resting point owes no undo", () => {
    expect(lines({}, { nodes: { b: node(), c: node() } })).toEqual([]);
  });
});

describe("channel 4 to 6 corners", () => {
  const launch = { launcher: "a", targets: ["b"], isPerItem: false };

  it("a node after a branch, by a plain edge, is still inside the launch; past a join it is not", () => {
    const old = {
      launches: [launch],
      nodes: { a: node(), b: node(), c: node(), d: node() },
      edges: [
        { from: "a", to: "b", kind: "launch", writes: [] },
        { from: "b", to: "c", kind: "next", writes: [] },
        { from: "c", to: "d", kind: "join", writes: [] },
      ],
    };

    expect(lines(old, { ...old, launches: [] }, "c")).toHaveLength(1);
    expect(lines(old, { ...old, launches: [] }, "d")).toEqual([]);
  });

  it("the child that is gone and the finishes of a child with several, say all of them", () => {
    const child = (outputs: string[]) => ({
      nodes: {
        a: node(),
        b: node({ kind: "workflow", child: { workflow: "k", outputs } }),
        c: node(),
      },
    });

    expect(lines(child(["X", "W"]), child(["Y"]))).toEqual([
      "resume.incompatible-routing b: the child workflow k gives Y now, the execution waits for X, W",
    ]);
    expect(
      lines(child(["X", "W"]), { nodes: { a: node(), b: node({ kind: "workflow" }), c: node() } }),
    ).toEqual([
      "resume.incompatible-routing b: the child workflow k gives nothing now, the execution waits for X, W",
    ]);
  });

  it("a node new to the build is no tightened ceiling, nor a changed policy", () => {
    const added = { nodes: { a: node(), b: node(), c: node(), z: node({ maxVisits: 1 }) } };
    const edges = [
      { from: "a", to: "b", kind: "next", writes: [] },
      { from: "b", to: "z", kind: "next", writes: [] },
    ];

    expect(lines({}, { ...added, edges })).toEqual([]);
  });
});
