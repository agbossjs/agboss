/**
 * #1529: what `app.steer` checks before any store is read (`steer-checks.ts`): the thread as a key's text, the
 * actor required (`{ id, orgId? }` of keys' text, a non-blank id; a JavaScript `null` too), the instruction
 * non-empty text within 16 KiB of UTF-8, the agent one the workflow or a child it launches runs — each refusal
 * naming `SteerOptions`, the field and why, never the value.
 */
import { describe, expect, it } from "vitest";
import { agentsOf, checkedSteerOf, MAX_INSTRUCTION_BYTES } from "../../src/app/steer-checks.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";

const Root = Symbol("Root") as never;
const Child = Symbol("Child") as never;
const Grandchild = Symbol("Grandchild") as never;
const ResearchAgent = Symbol("ResearchAgent") as never;
const SummaryAgent = Symbol("SummaryAgent") as never;
const DeepAgent = Symbol("DeepAgent") as never;
const NotAnAgent = Symbol("NotAnAgent") as never;
const Start = Symbol("Start") as never;
const Leaf = Symbol("Leaf") as never;
const DecoyAgent = Symbol("DecoyAgent") as never;

const node = (id: string, kind: ComponentKind, component: unknown) => [id, { id, kind, component }];

/** A workflow's deps as the checks read them: its graph, and its children's deps by class. */
function depsOf(children = new Map<unknown, unknown>()) {
  const grandchild = {
    graph: {
      type: Grandchild,
      nodes: new Map([
        node("deep-agent", ComponentKind.Agent, DeepAgent),
        // a workflow node in deps that know no children (no childDepsOf at all): no agents of it
        node("leaf-workflow", ComponentKind.Workflow, Leaf),
      ] as never),
    },
  };
  // deps the lookup would give for the start's class: only a workflow node is ever looked up
  const decoy = {
    graph: {
      type: Start,
      nodes: new Map([node("decoy-agent", ComponentKind.Agent, DecoyAgent)] as never),
    },
  };
  const child = {
    graph: {
      type: Child,
      nodes: new Map([
        node("summary-agent", ComponentKind.Agent, SummaryAgent),
        node("grandchild-workflow", ComponentKind.Workflow, Grandchild),
        // recursion: the root again, never walked twice
        node("root-workflow", ComponentKind.Workflow, Root),
      ] as never),
    },
    // the root's deps again for a recursion: walked once, never forever
    childDepsOf: (workflow: unknown) =>
      workflow === Grandchild ? grandchild : workflow === Root ? deps : undefined,
  };
  const deps: unknown = {
    graph: {
      type: Root,
      nodes: new Map([
        node("root-workflow-start", ComponentKind.WorkflowStart, Start),
        node("research-agent", ComponentKind.Agent, ResearchAgent),
        node("child-workflow", ComponentKind.Workflow, Child),
        node("unknown-workflow", ComponentKind.Workflow, NotAnAgent),
      ] as never),
    },
    childDepsOf: (workflow: unknown): unknown =>
      children.get(workflow) ??
      (workflow === Child ? child : workflow === Start ? decoy : undefined),
  };
  return deps as never;
}

const THREAD = { tenantId: "default", threadId: "thread-1" };
const ACTOR = { id: "ops-lead" };

/** The refusal of a call: its DTO, field and reason. */
function refusalOf(options: object): { dto: string; path: string; reason: string } {
  try {
    checkedSteerOf(depsOf(), THREAD, options);
  } catch (error) {
    if (!(error instanceof ValidationError.DtoInvalid)) throw error;
    const [issue] = error.issues;
    return { dto: error.dto, path: issue?.path ?? "", reason: issue?.reason ?? "" };
  }
  throw new Error("the call was not refused");
}

describe("#1529: the agents a workflow runs", () => {
  it("are its own and those of every child at any depth, by name — the start and a workflow with no deps are not, and a recursion is walked once", () => {
    expect([...agentsOf(depsOf())]).toEqual([
      ["research-agent", ResearchAgent],
      ["summary-agent", SummaryAgent],
      ["deep-agent", DeepAgent],
    ]);
  });
});

describe("#1529: a checked call", () => {
  it("is the actor (with its organisation when given), the instruction and the agent named by name or class — no agent key when none is named", () => {
    expect(checkedSteerOf(depsOf(), THREAD, { actor: ACTOR, instruction: "do x" })).toStrictEqual({
      actor: { id: "ops-lead" },
      instruction: "do x",
    });
    expect(
      checkedSteerOf(depsOf(), THREAD, {
        actor: { id: "ops-lead", orgId: "ops", extra: 1 } as never,
        instruction: "do x",
        agent: SummaryAgent,
      }),
    ).toStrictEqual({
      actor: { id: "ops-lead", orgId: "ops" },
      instruction: "do x",
      targetAgent: "summary-agent",
    });
    expect(
      checkedSteerOf(depsOf(), THREAD, { actor: ACTOR, instruction: "x", agent: "deep-agent" }),
    ).toMatchObject({ targetAgent: "deep-agent" });
  });

  it("an instruction of exactly 16 KiB of UTF-8 is taken; one byte more is refused", () => {
    const exact = "é".repeat(MAX_INSTRUCTION_BYTES / 2);
    expect(MAX_INSTRUCTION_BYTES).toBe(16_384);
    expect(checkedSteerOf(depsOf(), THREAD, { actor: ACTOR, instruction: exact }).instruction).toBe(
      exact,
    );
    expect(refusalOf({ actor: ACTOR, instruction: `${exact}a` })).toEqual({
      dto: "SteerOptions",
      path: "instruction",
      reason: "a directive is at most 16384 bytes of UTF-8",
    });
  });

  it("refuses a missing or null actor, a blank id, a non-text id, an empty or non-text instruction and an unknown agent — naming the field and why", () => {
    const required = {
      dto: "SteerOptions",
      path: "actor",
      reason: "who steers is required: { id, orgId? }",
    };
    expect(refusalOf({ instruction: "x" })).toEqual(required);
    expect(refusalOf({ actor: null, instruction: "x" })).toEqual(required);
    expect(refusalOf({ actor: { id: " " }, instruction: "x" })).toEqual({
      dto: "SteerOptions",
      path: "actor.id",
      reason: "who steers is named by a non-blank id",
    });
    expect(refusalOf({ actor: { id: 7 }, instruction: "x" })).toMatchObject({
      dto: "SteerOptions",
      path: "actor.id",
    });
    const empty = {
      dto: "SteerOptions",
      path: "instruction",
      reason: "a directive is non-empty text",
    };
    expect(refusalOf({ actor: ACTOR, instruction: " \n" })).toEqual(empty);
    expect(refusalOf({ actor: ACTOR, instruction: 7 })).toEqual(empty);
    const unknown = {
      dto: "SteerOptions",
      path: "agent",
      reason: "names no @Agent of the workflow or of a child workflow it launches",
    };
    expect(refusalOf({ actor: ACTOR, instruction: "x", agent: "nobody-agent" })).toEqual(unknown);
    expect(refusalOf({ actor: ACTOR, instruction: "x", agent: NotAnAgent })).toEqual(unknown);
  });

  it("refuses a thread id that is no key's text before anything else, the actor's id never echoed", () => {
    expect(() =>
      checkedSteerOf(
        depsOf(),
        { ...THREAD, threadId: "x\uD800" },
        { actor: ACTOR, instruction: "x" },
      ),
    ).toThrow(ExecutionError.InvalidThreadId);
    expect(() =>
      checkedSteerOf(
        depsOf(),
        { ...THREAD, threadId: "x\uD800" },
        { actor: ACTOR, instruction: "x" },
      ),
    ).toThrow(expect.objectContaining({ rule: "lone-surrogate" }));
    try {
      checkedSteerOf(depsOf(), THREAD, { actor: { id: "secret\uD800" }, instruction: "x" });
    } catch (error) {
      expect((error as Error).message).not.toContain("secret");
    }
    expect.assertions(3);
  });
});
