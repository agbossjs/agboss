import { describe, expect, it } from "vitest";
import { WorkflowFinishTextDto } from "../../../src/dto/standard/framework.js";
import { historyOf, listOf, oneOf, optional } from "../../../src/flow/dto-wrappers.js";
import {
  runDataflow,
  statesOf,
  witnessPath,
  witnessSteps,
  MAX_SCOPES_PER_NODE,
} from "../../../src/flow/analyse/dataflow.js";
import { derivedWrites } from "../../../src/flow/analyse/derived-writes.js";
import { resolveFields, type ResolvedField } from "../../../src/flow/analyse/fields.js";
import { valueWrite, type FlowNode } from "../../../src/flow/analyse/flow-graph.js";
import {
  outdate,
  provenanceOf,
  readSlots,
  stepAlong,
  type Provenance,
} from "../../../src/flow/analyse/outdating.js";
import { projectInput } from "../../../src/flow/analyse/projection.js";
import {
  afterWrites,
  EMPTY_SCOPE,
  scopeKey,
  slotLabel,
  slotOf,
  slotOfField,
  slotOfValue,
  SlotStatus,
  writtenValue,
  type AbstractScope,
  type SlotKey,
  type SlotState,
} from "../../../src/flow/analyse/scope.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { OfferDraftDto, OfferSentDto } from "../fixtures/dtos.js";
import { edge, graphOf } from "./graph-fixture.js";

/**
 * #1457 (shard `flow-data`): the data-flow engine on hand-built values — the abstract scope, the outdating step, the worklist
 * and its witnesses, what a node writes and reads.
 */

const slot = (text: string): SlotKey => text as SlotKey;
const name = (text: string): ComponentName => text as ComponentName;
const state = (
  status: SlotStatus,
  more: Partial<Pick<SlotState, "producers" | "builtFrom" | "count">> = {},
): SlotState => ({ status, producers: [], builtFrom: [], count: 1, ...more });
const scopeOf = (entries: Readonly<Record<string, SlotState>>): AbstractScope =>
  new Map(Object.entries(entries).map(([key, value]) => [slot(key), value]));

/** A node with the declaration the rules read. */
const nodeOf = (text: string, kind: ComponentKind, options: object = {}): FlowNode =>
  ({ name: name(text), kind, declaration: { kind, options } }) as never;

const fieldOf = (text: string, at: SlotKey): ResolvedField => ({
  name: text,
  label: text,
  shape: OfferDraftDto,
  slot: at,
  isRequired: true,
  isList: false,
  isPassThrough: false,
});

describe("the abstract scope", () => {
  it("is one key however the slots were inserted", () => {
    const first = scopeOf({ BDto: state(SlotStatus.Current), ADto: state(SlotStatus.Current) });
    const second = scopeOf({ ADto: state(SlotStatus.Current), BDto: state(SlotStatus.Current) });
    expect(scopeKey(first)).toBe(scopeKey(second));
    expect(scopeKey(first)).not.toBe(scopeKey(EMPTY_SCOPE));
  });

  it("reads an empty slot as absent, with nothing in it", () => {
    expect(slotOf(EMPTY_SCOPE, slot("ADto"))).toStrictEqual({
      status: SlotStatus.Absent,
      producers: [],
      builtFrom: [],
      count: 0,
    });
  });

  it("names a slot as the flow spells it", () => {
    expect(slotLabel(slot("list:ADto"))).toBe("listOf(ADto)");
    expect(slotLabel(slot("list:oneOf(ADto,BDto)"))).toBe("listOf(oneOf(ADto,BDto))");
    expect(slotLabel(slot("ADto"))).toBe("ADto");
    expect(slotLabel(slot("xlist:ADto"))).toBe("xlist:ADto");
  });

  it("keys a polymorphic list by its sorted classes, a one-class list by its class", () => {
    expect(slotOfValue(listOf(OfferSentDto, OfferDraftDto))).toBe(
      "list:oneOf(OfferDraftDto,OfferSentDto)",
    );
    expect(slotOfValue(listOf(OfferDraftDto))).toBe("list:OfferDraftDto");
    expect(slotOfValue(OfferDraftDto)).toBe("OfferDraftDto");
  });

  it("reads a field: a history carries its bound, a list is a list, optional is not required", () => {
    expect(slotOfField(OfferDraftDto)).toStrictEqual({
      slot: "OfferDraftDto",
      isRequired: true,
      isList: false,
    });
    expect(slotOfField(listOf(OfferDraftDto))).toStrictEqual({
      slot: "list:OfferDraftDto",
      isRequired: true,
      isList: true,
    });
    expect(slotOfField(historyOf(OfferDraftDto))).toStrictEqual({
      slot: "OfferDraftDto",
      isRequired: true,
      isList: false,
      history: {},
    });
    expect(slotOfField(historyOf(OfferDraftDto, { maxPrevious: 3 }))).toStrictEqual({
      slot: "OfferDraftDto",
      isRequired: true,
      isList: false,
      history: { maxPrevious: 3 },
    });
    expect(slotOfField(optional(listOf(OfferDraftDto)))).toStrictEqual({
      slot: "list:OfferDraftDto",
      isRequired: false,
      isList: true,
    });
  });

  it("unwraps an optional value and leaves a list or a class as it is", () => {
    expect(writtenValue(optional(OfferDraftDto))).toStrictEqual({
      value: OfferDraftDto,
      isOptional: true,
    });
    const list = listOf(OfferDraftDto, OfferSentDto);
    expect(writtenValue(list)).toStrictEqual({ value: list, isOptional: false });
    expect(writtenValue(OfferDraftDto)).toStrictEqual({ value: OfferDraftDto, isOptional: false });
  });

  it("writes nothing: the very scope, nothing written", () => {
    const scope = scopeOf({ ADto: state(SlotStatus.Current) });
    const [only, ...rest] = afterWrites(scope, [], { producers: [name("p")], builtFrom: [] });
    expect(rest).toEqual([]);
    expect(only?.scope).toBe(scope);
    expect(only?.written.size).toBe(0);
  });

  it("writes a value with its sorted producers and its sorted, distinct sources", () => {
    const [only] = afterWrites(EMPTY_SCOPE, [valueWrite(OfferDraftDto, false)], {
      producers: [name("b-agent"), name("a-agent")],
      builtFrom: [slot("ZDto"), slot("ADto"), slot("ZDto")],
    });
    expect(slotOf(only?.scope ?? EMPTY_SCOPE, slot("OfferDraftDto"))).toStrictEqual({
      status: SlotStatus.Current,
      producers: ["a-agent", "b-agent"],
      builtFrom: ["ADto", "ZDto"],
      count: 1,
    });
    expect([...(only?.written ?? [])]).toEqual(["OfferDraftDto"]);
  });

  it("counts the values one step puts in a slot, and splits an optional one in two scopes", () => {
    const outs = afterWrites(
      EMPTY_SCOPE,
      [
        valueWrite(OfferDraftDto, false),
        valueWrite(OfferDraftDto, false),
        valueWrite(optional(OfferSentDto), false),
      ],
      { producers: [name("p")], builtFrom: [] },
    );
    expect(outs.map((out) => out.scope.size).sort()).toEqual([1, 2]);
    expect(slotOf(outs[0]?.scope ?? EMPTY_SCOPE, slot("OfferDraftDto")).count).toBe(2);
  });
});

describe("the outdating step", () => {
  const provenance = (
    fields: Record<string, readonly SlotKey[]>,
    readsEverything: readonly string[] = [],
  ): Provenance => ({
    fields: new Map(
      Object.entries(fields).map(([node, slots]) => [
        name(node),
        slots.map((one) => fieldOf(String(one), one)),
      ]),
    ),
    readsEverything: new Set(readsEverything.map(name)),
  });

  it("marks only an agent without input as reading everything", () => {
    const graph = graphOf(
      [
        nodeOf("free-agent", ComponentKind.Agent, { input: undefined }),
        nodeOf("typed-agent", ComponentKind.Agent, { input: { a: OfferDraftDto } }),
        nodeOf("plain-action", ComponentKind.Action, {}),
        nodeOf("plain-finish", ComponentKind.WorkflowFinish, {}),
      ],
      [],
      [],
    );
    expect([...provenanceOf(graph, new Map()).readsEverything]).toEqual(["free-agent"]);
  });

  it("reads the current slots of a producer: its fields, once each, sorted, none for an unknown one", () => {
    const scope = scopeOf({
      CDto: state(SlotStatus.Current),
      ADto: state(SlotStatus.Current),
      BDto: state(SlotStatus.Outdated),
      DDto: state(SlotStatus.Maybe),
    });
    const known = provenance({
      reader: [slot("CDto"), slot("BDto"), slot("ADto"), slot("CDto"), slot("DDto"), slot("ZDto")],
    });
    expect(readSlots(scope, name("reader"), known)).toEqual(["ADto", "CDto"]);
    expect(readSlots(scope, name("stranger"), known)).toEqual([]);
    expect(readSlots(scope, name("reader"), provenance({}, ["reader"]))).toEqual(["ADto", "CDto"]);
    expect(readSlots(EMPTY_SCOPE, name("reader"), provenance({}, ["reader"]))).toEqual([]);
  });

  it("outdates what was built from a replaced value, and says through what", () => {
    const before = scopeOf({
      ADto: state(SlotStatus.Current),
      BDto: state(SlotStatus.Current, { builtFrom: [slot("ADto")] }),
      CDto: state(SlotStatus.Current, { builtFrom: [slot("BDto")] }),
      DDto: state(SlotStatus.Current),
    });
    const after = new Map(before).set(slot("ADto"), state(SlotStatus.Current));
    const out = outdate(before, after, new Set([slot("ADto")]));
    expect([...out.replaced]).toEqual(["ADto"]);
    expect(slotOf(out.scope, slot("BDto")).status).toBe(SlotStatus.Outdated);
    expect(slotOf(out.scope, slot("CDto")).status).toBe(SlotStatus.Outdated);
    expect(slotOf(out.scope, slot("DDto")).status).toBe(SlotStatus.Current);
    expect(out.causes.get(slot("BDto"))).toBe("ADto");
    expect(out.causes.get(slot("CDto"))).toBe("BDto");
  });

  it("starts no cascade from a slot that was empty before, and ends it at a value read of a written slot", () => {
    const before = scopeOf({ BDto: state(SlotStatus.Current, { builtFrom: [slot("ADto")] }) });
    const after = new Map(before).set(slot("ADto"), state(SlotStatus.Current));
    const out = outdate(before, after, new Set([slot("ADto")]));
    expect([...out.replaced]).toEqual([]);
    expect(slotOf(out.scope, slot("BDto")).status).toBe(SlotStatus.Current);
  });

  it("leaves a value that was outdated before with the cause that outdated it", () => {
    const before = scopeOf({
      ADto: state(SlotStatus.Current),
      BDto: state(SlotStatus.Outdated, { builtFrom: [slot("ADto")] }),
    });
    const after = new Map(before).set(slot("ADto"), state(SlotStatus.Current));
    const out = outdate(before, after, new Set([slot("ADto")]));
    expect(slotOf(out.scope, slot("BDto")).status).toBe(SlotStatus.Outdated);
    expect(out.causes.size).toBe(0);
  });

  it("never outdates a value the same step writes, even built from a replaced one", () => {
    const before = scopeOf({ ADto: state(SlotStatus.Current) });
    const after = scopeOf({ ADto: state(SlotStatus.Current, { builtFrom: [slot("ADto")] }) });
    const out = outdate(before, after, new Set([slot("ADto")]));
    expect(slotOf(out.scope, slot("ADto")).status).toBe(SlotStatus.Current);
    expect(out.causes.size).toBe(0);
    // what it was built from and replaced is no source any more
    expect(slotOf(out.scope, slot("ADto")).builtFrom).toEqual([]);
  });

  it("keeps as sources only the slots still current after the write", () => {
    const before = scopeOf({
      ADto: state(SlotStatus.Current),
      BDto: state(SlotStatus.Current),
      CDto: state(SlotStatus.Outdated),
    });
    const after = new Map(before)
      .set(
        slot("XDto"),
        state(SlotStatus.Current, { builtFrom: [slot("ADto"), slot("BDto"), slot("CDto")] }),
      )
      .set(slot("BDto"), state(SlotStatus.Current));
    const out = outdate(before, after, new Set([slot("XDto"), slot("BDto")]));
    expect(slotOf(out.scope, slot("XDto")).builtFrom).toEqual(["ADto"]);
  });

  it("outdates the slices of a polymorphic list a step writes, and what was built from them", () => {
    const list = slot("list:oneOf(OfferDraftDto,OfferSentDto)");
    const before = scopeOf({
      "list:OfferDraftDto": state(SlotStatus.Current),
      "list:OfferSentDto": state(SlotStatus.Outdated),
      "list:ProfileDto": state(SlotStatus.Current),
      ADto: state(SlotStatus.Current, { builtFrom: [slot("list:OfferDraftDto")] }),
    });
    const after = new Map(before).set(list, state(SlotStatus.Current));
    const out = outdate(before, after, new Set([list]));
    expect(slotOf(out.scope, slot("list:OfferDraftDto")).status).toBe(SlotStatus.Outdated);
    expect(slotOf(out.scope, slot("list:OfferSentDto")).status).toBe(SlotStatus.Outdated);
    expect(slotOf(out.scope, slot("list:ProfileDto")).status).toBe(SlotStatus.Current);
    expect(slotOf(out.scope, slot("ADto")).status).toBe(SlotStatus.Outdated);
    expect(out.causes.get(slot("list:OfferDraftDto"))).toBe(list);
    expect(out.causes.has(slot("list:OfferSentDto"))).toBe(false);
    expect(out.causes.get(slot("ADto"))).toBe("list:OfferDraftDto");
  });

  it("leaves the list and its slices current when one step writes them all", () => {
    const writes = derivedWrites(
      nodeOf("lister-agent", ComponentKind.Agent, { output: listOf(OfferDraftDto, OfferSentDto) }),
    );
    const edgeOf = edge("lister-agent", "next-agent");
    const [step] = stepAlong({ ...edgeOf, writes }, EMPTY_SCOPE, provenance({}));
    expect([...(step?.scope.values() ?? [])].map((one) => one.status)).toEqual([
      SlotStatus.Current,
      SlotStatus.Current,
      SlotStatus.Current,
    ]);
    expect(step?.causes.size).toBe(0);
    expect(step?.replaced.size).toBe(0);
  });

  it("writes along an edge from what the producer read", () => {
    const scope = scopeOf({ ADto: state(SlotStatus.Current), BDto: state(SlotStatus.Current) });
    const writes = [valueWrite(OfferDraftDto, false)];
    const [step] = stepAlong(
      { ...edge("worker", "next"), writes },
      scope,
      provenance({ worker: [slot("BDto")] }),
    );
    expect(slotOf(step?.scope ?? EMPTY_SCOPE, slot("OfferDraftDto"))).toMatchObject({
      producers: ["worker"],
      builtFrom: ["BDto"],
    });
  });
});

describe("the data-flow engine", () => {
  const dtos = Array.from({ length: 13 }, (_, index) => {
    const dto = class {
      readonly marker = true;
    };
    Object.defineProperty(dto, "name", { value: `Opt${String(index)}Dto` });
    return dto;
  });

  it("finds the states breadth-first with their depth and parent", () => {
    const writeDraft = [valueWrite(OfferDraftDto, false)];
    const graph = graphOf(
      [],
      [
        { ...edge("start", "middle"), writes: writeDraft },
        { ...edge("middle", "end"), writes: [valueWrite(OfferSentDto, false)] },
        { ...edge("start", "end"), writes: [] },
      ],
      ["start"],
    );
    const flow = runDataflow(graph, new Map());
    const [first] = statesOf(flow, name("start"));
    expect(first).toStrictEqual({ scope: EMPTY_SCOPE, key: scopeKey(EMPTY_SCOPE), depth: 0 });
    expect(statesOf(flow, name("middle")).map((one) => one.depth)).toEqual([1]);
    expect(statesOf(flow, name("end")).map((one) => one.depth)).toEqual([1, 2]);
    const [direct, long] = statesOf(flow, name("end"));
    expect(direct?.parent).toStrictEqual({ node: "start", key: scopeKey(EMPTY_SCOPE) });
    expect(long?.parent?.node).toBe("middle");
    expect(witnessPath(flow, { node: name("end"), key: long?.key ?? "" })).toEqual([
      "start",
      "middle",
      "end",
    ]);
    expect(
      witnessSteps(flow, { node: name("end"), key: direct?.key ?? "" }).map((step) => step.node),
    ).toEqual(["start", "end"]);
    expect(statesOf(flow, name("nowhere"))).toEqual([]);
  });

  it("names no step for a state that was never found", () => {
    const flow = runDataflow(graphOf([], [edge("start", "end")], ["start"]), new Map());
    expect(witnessSteps(flow, { node: name("nowhere"), key: "x" })).toEqual([]);
    expect(witnessSteps(flow, { node: name("end"), key: "not-a-key" })).toEqual([]);
    expect(witnessPath(flow, { node: name("start"), key: "not-a-key" })).toEqual([]);
  });

  it("stops at the limit: exactly that many scopes, the first one past it rejected", () => {
    // thirteen optional values: 2^13 scopes reach the node, only the limit is kept
    const optionals = dtos.map((dto) => valueWrite(optional(dto as never), false));
    const flow = runDataflow(
      graphOf([], [{ ...edge("start", "wide"), writes: optionals }], ["start"]),
      new Map(),
    );
    const wide = flow.scopes.get(name("wide"));
    expect(MAX_SCOPES_PER_NODE).toBe(4096);
    expect(wide?.states.size).toBe(MAX_SCOPES_PER_NODE);
    expect(wide?.isTooLarge).toBe(true);
    expect(wide?.rejected).toBeDefined();
    expect(wide?.states.has(scopeKey(wide.rejected ?? EMPTY_SCOPE))).toBe(false);
  });

  it("is not too large at exactly the limit", () => {
    const optionals = dtos.slice(0, 12).map((dto) => valueWrite(optional(dto as never), false));
    const flow = runDataflow(
      graphOf([], [{ ...edge("start", "wide"), writes: optionals }], ["start"]),
      new Map(),
    );
    const wide = flow.scopes.get(name("wide"));
    expect(wide?.states.size).toBe(4096);
    expect(wide?.isTooLarge).toBe(false);
    expect(wide?.rejected).toBeUndefined();
  });
});

describe("what a node writes", () => {
  it("gives a start its input: one value, or one per field", () => {
    expect(
      derivedWrites(nodeOf("s", ComponentKind.WorkflowStart, { input: OfferDraftDto })),
    ).toStrictEqual([{ shape: OfferDraftDto, isCase: false }]);
    expect(
      derivedWrites(
        nodeOf("s", ComponentKind.WorkflowStart, { input: { a: OfferDraftDto, b: OfferSentDto } }),
      ).map((write) => write.shape),
    ).toEqual([OfferDraftDto, OfferSentDto]);
  });

  it("gives a router nothing, even one that declares an output", () => {
    expect(derivedWrites(nodeOf("r", ComponentKind.Router, { output: OfferDraftDto }))).toEqual([]);
  });

  it("gives a text agent its reply, as a plain write", () => {
    expect(derivedWrites(nodeOf("t", ComponentKind.Agent, {}))).toStrictEqual([
      { shape: WorkflowFinishTextDto, isCase: false },
    ]);
  });

  it("gives an agent with an output that output, and a polymorphic list its slices", () => {
    expect(
      derivedWrites(nodeOf("a", ComponentKind.Agent, { output: OfferDraftDto })),
    ).toStrictEqual([{ shape: OfferDraftDto, isCase: false }]);
    expect(
      derivedWrites(
        nodeOf("a", ComponentKind.Action, { output: listOf(OfferDraftDto, OfferSentDto) }),
      ).length,
    ).toBe(3);
  });

  it("gives nothing for an action without an output and nothing itself for a oneOf output", () => {
    expect(derivedWrites(nodeOf("a", ComponentKind.Action, {}))).toEqual([]);
    expect(
      derivedWrites(
        nodeOf("a", ComponentKind.Agent, { output: oneOf(OfferDraftDto, OfferSentDto) }),
      ),
    ).toEqual([]);
  });
});

describe("what a node reads", () => {
  const children: never[] = [];
  it("resolves the fields of an agent, a text agent's implicit message and a finish's output", () => {
    const graph = graphOf(
      [
        nodeOf("typed-action", ComponentKind.Action, {
          input: { draft: OfferDraftDto, more: listOf(OfferSentDto) },
        }),
        nodeOf("text-agent", ComponentKind.Agent, {}),
        nodeOf("a-router", ComponentKind.Router, { input: { pick: OfferDraftDto } }),
        nodeOf("bare-router", ComponentKind.Router, {}),
        nodeOf("a-start", ComponentKind.WorkflowStart, {}),
        nodeOf("class-finish", ComponentKind.WorkflowFinish, { output: OfferDraftDto }),
        nodeOf("list-finish", ComponentKind.WorkflowFinish, { output: listOf(OfferSentDto) }),
      ],
      [],
      [],
    );
    const fields = resolveFields(graph, children);
    expect(
      fields
        .get(name("typed-action"))
        ?.map((field) => [field.name, field.label, field.slot, field.isList]),
    ).toEqual([
      ["draft", "typed-action.draft (OfferDraftDto)", "OfferDraftDto", false],
      ["more", "typed-action.more (listOf(OfferSentDto))", "list:OfferSentDto", true],
    ]);
    expect(fields.get(name("text-agent"))?.map((field) => field.name)).toEqual(["message"]);
    expect(fields.get(name("a-router"))?.map((field) => field.name)).toEqual(["pick"]);
    expect(fields.has(name("bare-router"))).toBe(false);
    expect(fields.has(name("a-start"))).toBe(false);
    expect(fields.get(name("class-finish"))).toStrictEqual([
      {
        name: "OfferDraftDto",
        label: "class-finish (OfferDraftDto)",
        shape: OfferDraftDto,
        slot: "OfferDraftDto",
        isRequired: true,
        isList: false,
        isPassThrough: true,
      },
    ]);
    expect(fields.get(name("list-finish"))?.[0]).toMatchObject({
      name: "listOf(OfferSentDto)",
      label: "list-finish (listOf(OfferSentDto))",
      slot: "list:OfferSentDto",
      isRequired: true,
      isList: true,
      isPassThrough: true,
    });
  });

  it("names the field of a finish with an anonymous output class by that class's name, the empty one", () => {
    const anonymous = class {
      readonly marker = true;
    };
    Object.defineProperty(anonymous, "name", { value: "" });
    const graph = graphOf(
      [nodeOf("odd-finish", ComponentKind.WorkflowFinish, { output: anonymous })],
      [],
      [],
    );
    expect(resolveFields(graph, children).get(name("odd-finish"))?.[0]).toMatchObject({
      name: "",
      label: "odd-finish ((anonymous class))",
    });
  });

  it("gives a child workflow the fields of the starts its edges enter through, none when no edge does", () => {
    const graph = graphOf([nodeOf("child", ComponentKind.Workflow, {})], [], []);
    expect(resolveFields(graph, children).get(name("child"))).toEqual([]);
  });
});

describe("the shapes of an input", () => {
  const fields = [
    fieldOf("draft", slot("OfferDraftDto")),
    { ...fieldOf("OfferSentDto", slot("OfferSentDto")), isPassThrough: true },
  ];

  it("projects every scope onto the fields, not the pass-through one, and drops duplicates", () => {
    const sameA = scopeOf({
      OfferDraftDto: state(SlotStatus.Current, { producers: [name("a")] }),
      ShortlistDto: state(SlotStatus.Current),
    });
    const sameB = scopeOf({
      OfferDraftDto: state(SlotStatus.Outdated, { producers: [name("a")] }),
    });
    const absent = scopeOf({ ProfileDto: state(SlotStatus.Current, { producers: [name("z")] }) });
    const shapes = projectInput([sameA, sameB, absent], fields);
    expect(shapes).toEqual([
      [{ name: "draft", isPresent: false, producers: [] }],
      [{ name: "draft", isPresent: true, producers: ["a"] }],
    ]);
  });

  it("orders the shapes whatever the order of the scopes", () => {
    const one = scopeOf({ OfferDraftDto: state(SlotStatus.Current, { producers: [name("a")] }) });
    const none = scopeOf({});
    expect(projectInput([one, none], fields)).toEqual(projectInput([none, one], fields));
    expect(projectInput([one, none], fields)[0]).toEqual([
      { name: "draft", isPresent: false, producers: [] },
    ]);
  });
});
