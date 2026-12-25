/** #1621 — what a live fork leaves behind it, on records made by hand: checks, routers and undone work, in children too. */
import { describe, expect, it } from "vitest";
import { guardsBefore, undoableBefore, undoneBefore } from "../../../src/app/fork-skipped.js";
import { hiddenPaths, isIndistinct } from "../../../src/app/fork-hidden.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { compactedRecordOf } from "../../../src/infrastructure/execution-history-compaction.js";
import type { ExecutionHistoryRecord } from "../../../src/infrastructure/execution-history-types.js";
import { sampleOfRecord } from "../../../src/describe/expected-bounds.js";
import { MASK_FAILED } from "../../../src/pii/detector-timeout.js";
import { asFixture } from "../../helpers/as-fixture.js";

type Deps = Parameters<typeof guardsBefore>[1];

const Child = class Child {
  readonly is = "Child";
};
const Gone = class Gone {
  readonly is = "Gone";
};
const node = (id: string, kind: ComponentKind, options: object = {}, component?: unknown) =>
  [id, { id, kind, component, declaration: { kind, options } }] as const;
const depsOf = (nodes: readonly (readonly [string, object])[], more: object = {}): Deps =>
  asFixture<Deps>({
    graph: {
      type: class Own {
        readonly is = "Own";
      },
      nodes: new Map(nodes),
      branchNodes: new Set(),
      launches: [],
    },
    ...more,
  });
const INNER = depsOf([
  node("check", ComponentKind.Action, { effect: "read-only" }),
  node("read", ComponentKind.Action, {
    effect: "read-only",
    output: class Out {
      readonly is = "Out";
    },
  }),
  node("write", ComponentKind.Action, { effect: "idempotent" }),
  node("hold", ComponentKind.Action, {
    effect: "idempotent",
    compensateWith: class Undo {
      readonly is = "Undo";
    },
  }),
  node("route", ComponentKind.Router),
]);
const DEPS = depsOf(
  [
    node("read", ComponentKind.Action, {
      effect: "read-only",
      output: class Out {
        readonly is = "Out";
      },
    }),
    node("agent", ComponentKind.Agent),
    node("sub", ComponentKind.Workflow, {}, Child),
    node("gone", ComponentKind.Workflow, {}, Gone),
    node("last", ComponentKind.Agent),
  ],
  { childDepsOf: (component: unknown) => (component === Child ? INNER : undefined) },
);

const step = (nodeId: string, more: object = {}) => ({
  step: { nodeId, visitNumber: 1 },
  guardrailDecisions: [],
  ...more,
});
const child = (nodeId: string, steps: readonly object[], more: object = {}) => ({
  launchedBy: { nodeId, visitNumber: 1 },
  status: "finished",
  children: [],
  steps,
  ...more,
});
const recordOf = (more: object): ExecutionHistoryRecord =>
  asFixture<ExecutionHistoryRecord>({
    executionId: "root",
    steps: [step("read"), step("agent"), step("sub"), step("last")],
    children: [],
    compensations: [],
    ...more,
  });

describe("the checks before a step", () => {
  it("are none for steps that check nothing", () => {
    expect(
      guardsBefore(recordOf({ children: [child("sub", [step("read"), step("write")])] }), DEPS, 4),
    ).toEqual([]);
  });

  it("are the steps with a guardrail, declared now or decided then", () => {
    const decided = recordOf({
      steps: [step("read"), step("agent", { guardrailDecisions: [{}] }), step("last")],
    });
    expect(guardsBefore(decided, DEPS, 1)).toEqual([]);
    expect(guardsBefore(decided, DEPS, 2)).toEqual(["agent:1"]);

    for (const side of ["inputOf", "outputOf"]) {
      const guardrails = {
        inputOf: () => [],
        outputOf: () => [],
        [side]: (id: string) => (id === "agent" ? [{}] : []),
      };
      const guarded = asFixture<Deps>({ ...DEPS, guardrails });
      expect(guardsBefore(recordOf({}), guarded, 4)).toEqual(["agent:1"]);
    }
  });

  it("in a child, at any depth, are the launching step's; a child of a workflow that is gone may have some", () => {
    const checked = child("sub", [step("check")]);
    const copy = child("sub#2", [step("check")]);

    expect(guardsBefore(recordOf({ children: [checked] }), DEPS, 2)).toEqual([]);
    expect(guardsBefore(recordOf({ children: [checked] }), DEPS, 3)).toEqual(["sub:1"]);
    // a copy in a launch is no step of the path: it counts for the launches before the step
    expect(guardsBefore(recordOf({ children: [copy] }), DEPS, 4)).toEqual(["sub:1"]);
    const lost = recordOf({ steps: [step("read"), step("gone")], children: [child("gone", [])] });
    expect(guardsBefore(lost, DEPS, 2)).toEqual(["gone:1"]);
  });
});

describe("the undone work before a step", () => {
  const undone = (nodeId: string) => ({ compensated: { nodeId, visitNumber: 1 } });

  it("is every step with an undo, whatever became of it", () => {
    const record = recordOf({ compensations: [{ ...undone("agent"), status: "failed" }] });

    expect(undoneBefore(record, DEPS, 1)).toEqual([]);
    expect(undoneBefore(record, DEPS, 2)).toEqual(["agent:1"]);
  });

  it("of a child is the launching step's: undone by its parent, or by itself when it failed or a step of it did", () => {
    const held = [step("hold")];
    const of = (more: object, compensations: readonly object[] = []) =>
      undoneBefore(recordOf({ children: [child("sub", held, more)], compensations }), DEPS, 4);

    expect(of({})).toEqual([]);
    expect(of({}, [undone("hold")])).toContain("sub:1");
    expect(of({ status: "failed" })).toEqual(["sub:1"]);
    expect(of({ steps: [...held, step("write", { error: {} })] })).toEqual(["sub:1"]);
    expect(of({ status: "failed", steps: [step("write")] })).toEqual([]);
  });
});

it("the steps that can be undone are the record's own with an undo, and those of a child", () => {
  const held = recordOf({ children: [child("sub", [step("hold")])] });

  expect(undoableBefore(held, DEPS, 2)).toEqual([]);
  expect(undoableBefore(held, DEPS, 3)).toEqual(["sub:1"]);
  expect(undoableBefore(recordOf({ steps: [step("hold"), step("write")] }), INNER, 2)).toEqual([
    "hold:1",
  ]);
  const read = child("sub", [step("read")]);
  expect(undoableBefore(recordOf({ children: [read] }), DEPS, 4)).toEqual([]);
  // a child the record does not have may have done something
  expect(undoableBefore(recordOf({}), DEPS, 4)).toEqual(["sub:1"]);
});

describe("what a mask leaves", () => {
  it.each([
    ["a placeholder in a text", "mail <email> now"],
    ["a token", "<email:3f9ac2>"],
    ["a placeholder of a field with an underscore", "<card_token>"],
    ["a token of one", "<card_token:3f9ac2>"],
    ["a partial mask", "•••• 4242"],
    ["a mask that failed", MASK_FAILED],
  ])("%s is found by its path", (_what, text) => {
    expect(hiddenPaths("input", { a: [{ b: text }], c: "plain" })).toEqual(["input.a[0].b"]);
  });

  it("a summary is one, what is no text or placeholder is none", () => {
    expect(hiddenPaths("input", { a: { $summary: "long" } })).toEqual(["input.a"]);
    expect(hiddenPaths("input", { a: 1, b: null, c: "1 < 2 > 0", d: "<3" })).toEqual([]);
  });

  it("two values look alike under a bare placeholder, not under a token", () => {
    expect(isIndistinct({ id: "<user>" })).toBe(true);
    expect(isIndistinct({ id: "<user_id>" })).toBe(true);
    expect(isIndistinct({ id: "a•••" })).toBe(true);
    expect(isIndistinct({ id: "<user:3f9ac2>" })).toBe(false);
  });
});

describe("a fork's record", () => {
  it("is no sample of a whole run", () => {
    expect(
      sampleOfRecord(asFixture<ExecutionHistoryRecord>({ replayOf: "source" })),
    ).toBeUndefined();
  });

  it("keeps what it was forked from when it is compacted, and not what its nodes were", () => {
    const compacted = compactedRecordOf(recordOf({ replayOf: "source", graph: {} }));

    expect(compacted.replayOf).toBe("source");
    expect(compacted).not.toHaveProperty("graph");
  });
});
