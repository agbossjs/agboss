import { asFixture } from "../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import { restingProblems, ResumeProblemCode } from "../../src/resume/resume-relation.js";
import {
  SeenStatus,
  SNAPSHOT_FORMAT_VERSION,
  type ResumeNode,
  type ResumeSnapshot,
  type WorkflowResumeContract,
} from "../../src/resume/resume-snapshot.js";

/**
 * #1465: the relation over two hand-built snapshots, so each message and each guard of every channel is read from
 * one small graph: `a → b → c`, the execution resting at `b`.
 */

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

const POINT = { workflow: "w", node: "b" };

/** The problems, as `[code] node: message` lines, of an execution resting at `b` of `w`. */
function lines(
  old: Partial<WorkflowResumeContract>,
  next: Partial<WorkflowResumeContract>,
  root?: string,
  extra: Record<string, WorkflowResumeContract> = {},
): string[] {
  return restingProblems(
    snapshot({ w: flow(old), ...extra }),
    snapshot({ w: flow(next), ...extra }),
    POINT,
    root,
  ).map((one) => `${one.code} ${one.node}: ${one.message}`);
}

const reading = (slot: string, isRequired = true) => ({ slot, isRequired, isHistory: false });
const object = (required: string[], properties: Record<string, unknown>) => ({
  type: "object",
  required,
  properties,
});
const text = { type: "string" };
const number = { type: "number" };

describe("the resting point itself", () => {
  it("is compatible when nothing changed, and when the old build had no such node", () => {
    expect(lines({}, {})).toEqual([]);
    expect(
      restingProblems(snapshot({ w: flow() }), snapshot({ w: flow() }), {
        workflow: "w",
        node: "gone",
      }),
    ).toEqual([]);
    expect(restingProblems(snapshot({}), snapshot({ w: flow() }), POINT)).toEqual([]);
  });

  it("a workflow, a node or a kind that is gone is named", () => {
    expect(
      restingProblems(snapshot({ w: flow() }), snapshot({}), POINT).map((one) => one.message),
    ).toEqual(["w is not a workflow of the new build"]);
    expect(lines({}, { nodes: { a: node(), c: node() } })).toEqual([
      expect.stringContaining("b is not a node of w now (a renamed node is a removed one)"),
    ]);
    expect(lines({}, { nodes: { a: node(), b: node({ kind: "agent" }), c: node() } })).toEqual([
      "resume.node-changed b: b was a step, it is a agent now",
    ]);
  });
});

describe("what a root hands down to the child an execution rests inside of", () => {
  const root = (over: Partial<WorkflowResumeContract>) => ({ r: flow(over) });

  it("is checked when the root is another workflow than the one the point is in", () => {
    const old = snapshot({ w: flow(), ...root({ piiHandedDown: "x", limits: { maxSteps: 9 } }) });
    const next = snapshot({ w: flow(), ...root({ piiHandedDown: "y", limits: { maxSteps: 3 } }) });

    expect(restingProblems(old, next, POINT, "r").map((one) => [one.code, one.workflow])).toEqual([
      [ResumeProblemCode.PiiPolicyChanged, "r"],
      [ResumeProblemCode.TightenedLimit, "r"],
    ]);
    expect(restingProblems(old, next, POINT, "w")).toEqual([]);
    expect(restingProblems(old, next, POINT)).toEqual([]);
  });

  it("reads the contexts of the root, and a root that is not in a snapshot says nothing", () => {
    const old = snapshot({
      w: flow(),
      ...root({ contexts: { tenant: object(["t"], { t: text }), execution: {} } }),
    });
    const next = snapshot({
      w: flow(),
      ...root({ contexts: { tenant: object(["t"], { t: number }), execution: {} } }),
    });

    expect(restingProblems(old, next, POINT, "r").map((one) => one.code)).toEqual([
      ResumeProblemCode.IncompatibleContext,
    ]);
    expect(restingProblems(old, next, POINT, "nobody")).toEqual([]);
    expect(restingProblems(old, snapshot({ w: flow() }), POINT, "r")).toEqual([]);
    expect(restingProblems(snapshot({ w: flow() }), next, POINT, "r")).toEqual([]);
  });
});

describe("channel 1: the scope, the answer, the undo", () => {
  it("a held value a later node reads as a DTO the new build does not accept", () => {
    const held = node({ scopes: [[{ slot: "Order", status: SeenStatus.Current }]] });
    const old = {
      nodes: { a: node(), b: held, c: node({ reads: [reading("Order")] }) },
      schemas: { Order: object(["id"], { id: text }) },
    };

    expect(lines(old, { ...old, schemas: { Order: object(["id"], { id: number }) } })).toEqual([
      expect.stringMatching(/^resume\.incompatible-scope b: Order: Order: /),
    ]);
    expect(lines(old, { ...old, schemas: {} })).toEqual([
      "resume.incompatible-scope b: Order: Order is no longer a DTO of the workflow",
    ]);
    expect(lines({ ...old, schemas: {} }, { ...old, schemas: {} })).toEqual([]);
    expect(lines(old, { ...old, nodes: { ...old.nodes, c: node() } })).toEqual([]);
    expect(
      lines(old, { ...old, nodes: { ...old.nodes, c: node({ reads: [reading("Other")] }) } }),
    ).not.toContain(expect.stringContaining("incompatible-scope"));
  });

  it("a list slot is read as its DTO, a oneOf list as each of its DTOs", () => {
    const held = node({
      scopes: [
        [
          { slot: "list:oneOf(A,B)", status: SeenStatus.Current },
          { slot: "list:C", status: SeenStatus.Current },
        ],
      ],
    });
    const reads = node({ reads: [reading("list:oneOf(A,B)"), reading("list:C")] });
    const schemas = { A: object([], {}), B: object([], {}), C: object(["x"], { x: text }) };
    const old = { nodes: { a: node(), b: held, c: reads }, schemas };

    const problems = lines(old, {
      ...old,
      schemas: {
        A: object([], {}),
        B: object(["y"], { y: text }),
        C: object(["x"], { x: number }),
      },
    });

    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("list:oneOf(A,B): B: ");
    expect(problems[1]).toContain("list:C: C: ");
  });

  it("a required read the checkpoint does not hold is named; an optional, a held, a maybe and an outdated one by their status", () => {
    const scopeWith = (status: SeenStatus) => [[{ slot: "X", status }]];
    const at = (status: SeenStatus | undefined, isRequired: boolean, isHistory = false) => ({
      nodes: {
        a: node(),
        b: node({ scopes: status === undefined ? [] : scopeWith(status) }),
        c: node({ reads: [{ slot: "X", isRequired, isHistory }] }),
      },
    });
    const run = (status: SeenStatus | undefined, isRequired: boolean) =>
      lines(at(status, isRequired), at(status, isRequired)).length;

    expect(run(undefined, true)).toBe(1);
    expect(run(undefined, false)).toBe(0);
    expect(run(SeenStatus.Current, true)).toBe(0);
    expect(run(SeenStatus.Maybe, true)).toBe(1);
    expect(run(SeenStatus.Maybe, false)).toBe(0);
    expect(run(SeenStatus.Outdated, true)).toBe(1);
    expect(run(SeenStatus.Outdated, false)).toBe(1);
    expect(lines(at(undefined, true), at(undefined, true))).toEqual([
      "resume.missing-value b: c reads X, which the execution does not hold on every way there",
    ]);
  });

  it("a read is missing when ONE scope of the walk lacks it", () => {
    const both = node({
      scopes: [[{ slot: "X", status: SeenStatus.Current }], []],
    });
    const old = { nodes: { a: node(), b: both, c: node({ reads: [reading("X")] }) } };

    expect(lines(old, old)).toHaveLength(1);
  });

  it("a graph that is too large to walk says so", () => {
    const optionals = Array.from({ length: 13 }, (_, index) => ({
      slot: `S${String(index)}`,
      isOptional: true,
    }));
    const old = {
      edges: [
        { from: "a", to: "b", kind: "next", writes: [] },
        { from: "b", to: "c", kind: "next", writes: optionals },
      ],
    };

    expect(lines(old, old)).toEqual([
      "resume.analysis-too-large b: the new build's graph reaches too many scopes from here to be walked",
    ]);
  });

  it("a node of a failed launch settles its answers: a list is held, a single value maybe", () => {
    const edges = (isSeveral: boolean) => [
      { from: "a", to: "b", kind: "next", writes: [] },
      { from: "b", to: "c", kind: "join-error", writes: [], settled: [{ slot: "X", isSeveral }] },
    ];
    const nodes = { a: node(), b: node(), c: node({ reads: [reading("X")] }) };

    expect(lines({ nodes, edges: edges(true) }, { nodes, edges: edges(true) })).toEqual([]);
    expect(lines({ nodes, edges: edges(false) }, { nodes, edges: edges(false) })).toHaveLength(1);
    const held = {
      nodes: { ...nodes, b: node({ scopes: [[{ slot: "X", status: SeenStatus.Current }]] }) },
      edges: edges(false),
    };
    expect(lines(held, held)).toEqual([]);
  });

  it("a walk from a node with no scope held starts from an empty one", () => {
    const old = { nodes: { a: node(), b: node(), c: node({ reads: [reading("X", false)] }) } };

    expect(lines(old, old)).toEqual([]);
  });

  it("the answer of an external task: gone, removed fields, incompatible", () => {
    const ask = (answer: string[], schemas: WorkflowResumeContract["schemas"]) => ({
      nodes: { a: node(), b: node({ kind: "external-task", answer }), c: node() },
      schemas,
    });
    const old = ask(["Yes", "No"], { Yes: object(["note"], { note: text }), No: object([], {}) });

    expect(lines(old, ask(["Yes"], old.schemas))).toEqual([
      "resume.incompatible-answer b: No is no longer an answer of b (it answers with Yes)",
    ]);
    expect(lines(old, ask([], old.schemas))[0]).toContain("(it answers with nothing)");
    expect(
      lines(
        old,
        ask(["Yes", "No"], { Yes: object([], { other: text }), No: object([], {}) }),
      ).filter((line) =>
        line.includes("note is a required field of the answer that the new DTO no longer has"),
      ),
    ).toEqual([
      "resume.incompatible-answer b: the answer of b: Yes: note is a required field of the answer that the new DTO no longer has",
    ]);
    expect(
      lines(
        old,
        ask(["Yes", "No"], { Yes: object(["note"], { note: number }), No: object([], {}) }),
      )[0],
    ).toMatch(/^resume\.incompatible-answer b: the answer of b: Yes: /);
    expect(lines(old, old)).toEqual([]);
    // an old answer without a schema, or a schema that is no record, has no field to lose
    expect(lines(ask(["Yes"], {}), ask(["Yes"], { Yes: object([], {}) }))).toEqual([]);
    expect(lines(ask(["Yes"], { Yes: object(["n"], { n: text }) }), ask(["Yes"], {}))).toEqual([
      "resume.incompatible-answer b: the answer of b: Yes is no longer a DTO of the workflow",
    ]);
    expect(
      lines(
        ask(["Yes"], { Yes: JSON.parse("true") as Record<string, unknown> }),
        ask(["Yes"], { Yes: object([], {}) }),
      ).filter((line) => line.includes("required field")),
    ).toEqual([]);
    expect(
      lines(ask(["Yes"], { Yes: { type: "object" } }), ask(["Yes"], { Yes: { type: "object" } })),
    ).toEqual([]);
    expect(
      lines(
        ask(["Yes"], { Yes: { type: "object", required: ["a"] } }),
        ask(["Yes"], { Yes: { type: "object", properties: {} } }),
      ).filter((line) => line.includes("a is a required field")),
    ).toHaveLength(1);
    expect(
      lines(
        ask(["Yes"], { Yes: { type: "object", required: [1, "a"], properties: { a: text } } }),
        ask(["Yes"], { Yes: { type: "object", required: [1, "a"], properties: { a: text } } }),
      ),
    ).toEqual([]);
  });

  it("the undo of an action before the resting node", () => {
    const withUndo = (
      undo: ResumeNode["undo"] | undefined,
      schemas: WorkflowResumeContract["schemas"] = {},
    ) => ({
      nodes: { a: node(undo === undefined ? {} : { undo }), b: node(), c: node() },
      schemas,
    });
    const base = { compensator: "undo-a", reads: [] as string[] };

    expect(lines(withUndo(base), withUndo(base))).toEqual([]);
    expect(lines(withUndo(base), withUndo(undefined))).toEqual([
      "resume.incompatible-compensation b: a: no longer declares an undo, and an open entry of it may wait",
    ]);
    expect(lines(withUndo(base), withUndo({ ...base, compensator: "undo-z" }))).toEqual([
      "resume.incompatible-compensation b: a: its undo is undo-z now, the open entries name undo-a",
    ]);
    expect(
      lines(withUndo({ ...base, committer: "pay" }), withUndo({ ...base, committer: "refund" })),
    ).toEqual([
      "resume.incompatible-compensation b: a: its committer is refund now, the open entries name pay",
    ]);
    expect(lines(withUndo(base), withUndo({ ...base, committer: "refund" }))).toEqual([
      "resume.incompatible-compensation b: a: its committer is refund now, the open entries name none",
    ]);
    expect(lines(withUndo({ ...base, committer: "pay" }), withUndo(base))).toEqual([
      "resume.incompatible-compensation b: a: its committer is none now, the open entries name pay",
    ]);
    expect(lines(withUndo(base), withUndo({ ...base, reads: ["Order"] }))).toEqual([
      "resume.incompatible-compensation b: a: undo-a reads Order, which the open entries do not hold (they hold nothing)",
    ]);
    expect(
      lines(withUndo({ ...base, reads: ["Item"] }), withUndo({ ...base, reads: ["Order"] })),
    ).toEqual([
      "resume.incompatible-compensation b: a: undo-a reads Order, which the open entries do not hold (they hold Item)",
    ]);
    const schemas = { Order: object(["id"], { id: text }) };
    const reading1 = { ...base, reads: ["Order"] };
    expect(lines(withUndo(reading1, schemas), withUndo(reading1, schemas))).toEqual([]);
    expect(
      lines(
        withUndo(reading1, schemas),
        withUndo(reading1, { Order: object(["id"], { id: number }) }),
      )[0],
    ).toMatch(/^resume\.incompatible-compensation b: a: Order: Order: /);
  });

  it("an undo of the resting node itself, of a node after it, or of a node that cannot reach it, holds no entry", () => {
    const undo = { compensator: "u", reads: [] as string[] };
    const gone = { nodes: { a: node(), b: node({ undo }), c: node({ undo }) } };
    const next = { nodes: { a: node(), b: node(), c: node() } };
    const unreachable = {
      nodes: { a: node({ undo }), b: node(), c: node() },
      edges: [{ from: "b", to: "c", kind: "next", writes: [] }],
    };

    expect(lines(gone, next)).toEqual([]);
    expect(
      lines(unreachable, { ...unreachable, nodes: { a: node(), b: node(), c: node() } }),
    ).toEqual([]);
  });
});
