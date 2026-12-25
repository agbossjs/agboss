/**
 * #1457 (shard `scope-runtime`, S2, S3): the scope runtime on hand-built values — what an edge writes into a slot, what a node
 * reads from its slots, the cascade of a write, the facts of where a value came from, and the hydration of a value by its shape.
 */
import { describe, expect, it } from "vitest";
import { Integer, Text } from "../../../src/dto/index.js";
import { slotOfField, slotOfWrite } from "../../../src/flow/analyse/scope.js";
import type { ValueWrite } from "../../../src/flow/analyse/flow-graph.js";
import type { ResolvedField } from "../../../src/flow/analyse/fields.js";
import { listOf, optional, historyOf, Wrapper } from "../../../src/flow/dto-wrappers.js";
import { Metadata, trackValue } from "../../../src/flow/metadata.js";
import type { ValueMetadata } from "../../../src/flow/metadata.js";
import { ComponentKind, OutdatedReason, valueIdOf } from "../../../src/flow/runtime/records.js";
import type {
  OutdatedValueRecord,
  ScopeRecords,
  ScopeValueRecord,
} from "../../../src/flow/runtime/records.js";
import { writeAndOutdate } from "../../../src/flow/runtime/outdating.js";
import {
  assertInputPresent,
  elementProducerOf,
  isListOutput,
  previousOf,
  readInput,
  recordsOfWrites,
  type ScopeView,
} from "../../../src/flow/runtime/scope.js";
import { metadataOf } from "../../../src/flow/runtime/scope-metadata.js";
import {
  classOfValue,
  hydratedForShape,
  hydratedValue,
} from "../../../src/flow/runtime/shape-hydration.js";
import { RequiredInputMissingError } from "../../../src/flow/runtime/hold-errors.js";

class NoteDto {
  @Text() text!: string;
}
class ScoreDto {
  @Text() vendor!: string;
  @Integer() score!: number;
}
class FlagDto {
  @Text() vendor!: string;
  @Text() flag!: string;
}
class WriterAgent {
  readonly fixture = true;
}
class EditorAgent {
  readonly fixture = true;
}

const slotOfNote = slotOfField(NoteDto).slot;
const slotOfScore = slotOfField(ScoreDto).slot;
const slotOfScores = slotOfField(listOf(ScoreDto)).slot;
const slotOfMixed = slotOfField(listOf(ScoreDto, FlagDto)).slot;

const record = (
  producer: string,
  visit: number,
  slot: string,
  value: unknown,
  builtFrom: readonly string[] = [],
  more: Partial<ScopeValueRecord> = {},
): ScopeValueRecord => ({
  valueId: valueIdOf(producer, visit, slot),
  slot,
  producer,
  value,
  builtFrom,
  ...more,
});

/** The facts recorded of a value read from a scope (any value: `undefined` when it carries none). */
const factsOf = (value: unknown) => Metadata.of(value as object);

/** A record the scope has outdated (by a value that is not read here). */
const outdatedOf = (one: ScopeValueRecord): OutdatedValueRecord => ({
  ...one,
  outdated: { byValueId: "x", reason: OutdatedReason.Replaced },
});

const graph = {
  nodes: new Map([
    ["writer", { component: WriterAgent }],
    ["editor", { component: EditorAgent }],
  ]),
  dtos: new Map<string, unknown>([
    ["ScoreDto", ScoreDto],
    ["FlagDto", FlagDto],
  ]),
} as never;

const noView: ScopeView = { scope: {}, outdatedValues: [] };

const write = (shape: ValueWrite["shape"], more: Partial<ValueWrite> = {}): ValueWrite => ({
  shape,
  isCase: false,
  ...more,
});

const node = (kind: ComponentKind, input?: unknown) =>
  ({
    id: "writer",
    kind,
    component: WriterAgent,
    declaration: { kind, options: { input } },
  }) as never;

const site = (
  n: ReturnType<typeof node>,
  visitNumber = 3,
  builtFrom: readonly string[] = ["a"],
) => ({
  node: n,
  visitNumber,
  builtFrom,
  scope: {},
});

describe("what an edge writes into a slot", () => {
  it("a value of a node that is no start goes into its slot as the record of that visit", () => {
    const given = { value: { text: "n" } };
    const written = recordsOfWrites(
      site(node(ComponentKind.Agent), 3, ["x", "y"]),
      [write(NoteDto)],
      given,
    );

    expect(written).toEqual({
      [slotOfNote]: {
        valueId: `writer:3/${slotOfNote}`,
        slot: slotOfNote,
        producer: "writer",
        value: { text: "n" },
        builtFrom: ["x", "y"],
      },
    });
    expect(Object.keys(written[slotOfNote] ?? {})).not.toContain("variant");
  });

  it("a variant of a class is kept on the record of the class's write, and only there", () => {
    const written = recordsOfWrites(site(node(ComponentKind.Agent)), [write(ScoreDto)], {
      value: { vendor: "v", score: 1 },
      variant: "ScoreDto",
    });
    expect(written[slotOfScore]?.variant).toBe("ScoreDto");

    // a list is not a class: its elements carry their variants, the record none
    const list = recordsOfWrites(site(node(ComponentKind.Agent)), [write(listOf(ScoreDto))], {
      value: [{ vendor: "v", score: 1 }],
      variant: "ScoreDto",
    });
    expect(Object.keys(list[slotOfScores] ?? {})).not.toContain("variant");
  });

  it("a start with a map of fields writes each field's own value into its slot", () => {
    const start = node(ComponentKind.WorkflowStart, { note: NoteDto, score: ScoreDto });
    const written = recordsOfWrites(start, [], { value: {} });
    expect(written).toEqual({});

    const both = recordsOfWrites(site(start), [write(NoteDto), write(ScoreDto)], {
      value: { note: { text: "n" }, score: { vendor: "v", score: 2 } },
    });
    expect(both[slotOfNote]?.value).toEqual({ text: "n" });
    expect(both[slotOfScore]?.value).toEqual({ vendor: "v", score: 2 });
    // a field the start has no value for is absent, not undefined
    const missing = recordsOfWrites(site(start), [write(optional(ScoreDto))], {
      value: { note: { text: "n" } },
    });
    expect(missing).toEqual({});
  });

  it("a write of a slot no field of the start names has no value", () => {
    const start = node(ComponentKind.WorkflowStart, { note: NoteDto });
    const written = recordsOfWrites(site(start), [write(listOf(ScoreDto))], {
      value: { note: { text: "n" } },
    });
    expect(Object.keys(written)).toEqual([slotOfScores]);
    expect(written[slotOfScores]?.value).toBeUndefined();
  });

  it("a start whose input is one DTO or a list gives its value whole", () => {
    const one = recordsOfWrites(
      site(node(ComponentKind.WorkflowStart, NoteDto)),
      [write(NoteDto)],
      { value: { text: "whole" } },
    );
    expect(one[slotOfNote]?.value).toEqual({ text: "whole" });
    const list = recordsOfWrites(
      site(node(ComponentKind.WorkflowStart, listOf(NoteDto))),
      [write(listOf(NoteDto))],
      { value: [{ text: "a" }] },
    );
    expect(Object.values(list)[0]?.value).toEqual([{ text: "a" }]);
    // a node that is no start never reads its value by field
    const agent = recordsOfWrites(
      site(node(ComponentKind.Agent, { note: NoteDto })),
      [write(NoteDto)],
      { value: { note: { text: "x" } } },
    );
    expect(agent[slotOfNote]?.value).toEqual({ note: { text: "x" } });
  });

  it("an optional value that is not there writes nothing; a present one writes, and a required one is written as it is", () => {
    expect(
      recordsOfWrites(site(node(ComponentKind.Agent)), [write(optional(NoteDto))], {
        value: undefined,
      }),
    ).toEqual({});
    const present = recordsOfWrites(site(node(ComponentKind.Agent)), [write(optional(NoteDto))], {
      value: { text: "n" },
    });
    expect(present[slotOfNote]?.value).toEqual({ text: "n" });
    const required = recordsOfWrites(site(node(ComponentKind.Agent)), [write(NoteDto)], {
      value: undefined,
    });
    expect(Object.keys(required)).toEqual([slotOfNote]);
    expect(required[slotOfNote]?.value).toBeUndefined();
  });

  it("a slice of a polymorphic list is the items of its class, in their order; none when there are none or the value is no list", () => {
    const mixed = listOf(ScoreDto, FlagDto);
    const items = [
      { variant: "ScoreDto", value: { vendor: "a", score: 1 } },
      { variant: "FlagDto", value: { vendor: "b", flag: "f" } },
      { variant: "ScoreDto", value: { vendor: "c", score: 3 } },
    ];
    const slice = write(listOf(ScoreDto), { sliceOf: mixed });
    const written = recordsOfWrites(site(node(ComponentKind.Agent)), [slice], { value: items });
    expect(written[slotOfWrite(slice)]?.value).toEqual([
      { vendor: "a", score: 1 },
      { vendor: "c", score: 3 },
    ]);

    const none = recordsOfWrites(site(node(ComponentKind.Agent)), [slice], {
      value: [{ variant: "FlagDto", value: { vendor: "b", flag: "f" } }],
    });
    expect(none[slotOfWrite(slice)]?.value).toEqual([]);
    const notList = recordsOfWrites(site(node(ComponentKind.Agent)), [slice], {
      value: { not: "a list" },
    });
    expect(notList[slotOfWrite(slice)]?.value).toEqual([]);
    // the shape of a slice that is a class, not a list of one, has no items
    const odd = write(NoteDto, { sliceOf: mixed });
    expect(
      recordsOfWrites(site(node(ComponentKind.Agent)), [odd], { value: items })[slotOfWrite(odd)]
        ?.value,
    ).toEqual([]);
  });
});

const field = (name: string, shape: ResolvedField["shape"]): ResolvedField => ({
  name,
  label: name,
  shape,
  ...slotOfField(shape),
  isPassThrough: false,
});

describe("what a node reads from its slots", () => {
  it("each field is the value of its slot, an instance of its class, with where it came from; what was read is sorted, once", () => {
    const a = record("writer", 1, slotOfNote, { text: "n" });
    const b = record("editor", 2, slotOfScore, { vendor: "v", score: 4 }, [a.valueId]);
    const view: ScopeView = { scope: { [a.slot]: a, [b.slot]: b }, outdatedValues: [] };

    const input = readInput(
      graph,
      { fields: [field("score", ScoreDto), field("note", NoteDto), field("again", NoteDto)] },
      view,
    );

    expect(input.read).toEqual([b.valueId, a.valueId].sort());
    expect(input.read).toHaveLength(2);
    expect(input.fields.note).toBeInstanceOf(NoteDto);
    expect(input.fields.again).toBeInstanceOf(NoteDto);
    expect(input.fields.score).toBeInstanceOf(ScoreDto);
    expect(Metadata.createdBy(input.fields.score as object)).toBe(EditorAgent);
    expect(factsOf(input.fields.score)).toMatchObject({
      valueId: b.valueId,
      slot: slotOfScore,
      visitNumber: 2,
    });
    // the parents are the values it was built from, resolved from the scope
    expect(factsOf(input.fields.score)?.parents.map((p) => p.valueId)).toEqual([a.valueId]);
  });

  it("a field with no value in the scope is left out, and reads nothing", () => {
    const view: ScopeView = { scope: {}, outdatedValues: [] };
    const input = readInput(graph, { fields: [field("note", optional(NoteDto))] }, view);
    expect(input).toEqual({ fields: {}, read: [] });
    expect(Object.keys(input.fields)).toEqual([]);
  });

  it("a historyOf field reads the current value and the earlier ones, oldest first, the last maxPrevious of them", () => {
    const current = record("writer", 4, slotOfNote, { text: "now" });
    const old = (visit: number) =>
      outdatedOf(record("writer", visit, slotOfNote, { text: `v${String(visit)}` }));
    const other = outdatedOf(record("writer", 9, slotOfScore, { vendor: "z", score: 0 }));
    const view: ScopeView = {
      scope: { [current.slot]: current },
      outdatedValues: [old(1), other, old(2), old(3)],
    };

    const all = readInput(graph, { fields: [field("h", historyOf(NoteDto))] }, view).fields.h as {
      current: unknown;
      previous: { text: string }[];
    };
    expect(all.current).toBeInstanceOf(NoteDto);
    expect(all.previous.map((p) => p.text)).toEqual(["v1", "v2", "v3"]);
    expect(all.previous[0]).toBeInstanceOf(NoteDto);
    const last2 = readInput(
      graph,
      { fields: [field("h", historyOf(NoteDto, { maxPrevious: 2 }))] },
      view,
    ).fields.h as { previous: { text: string }[] };
    expect(last2.previous.map((p) => p.text)).toEqual(["v2", "v3"]);
    expect(factsOf(last2.previous[0])?.visitNumber).toBe(2);
  });

  it("previousOf keeps every version without a bound, the last ones with one, and only its own slot's", () => {
    const olds = [1, 2, 3].map((visit) => outdatedOf(record("writer", visit, slotOfNote, visit)));
    const noBound = field("h", historyOf(NoteDto));
    const bound = field("h", historyOf(NoteDto, { maxPrevious: 1 }));
    expect(previousOf(noBound, olds).map((r) => r.value)).toEqual([1, 2, 3]);
    expect(previousOf(bound, olds).map((r) => r.value)).toEqual([3]);
    expect(previousOf(field("h", historyOf(ScoreDto)), olds)).toEqual([]);
    // a field that is no historyOf has no bound: every version of its slot
    expect(previousOf(field("n", NoteDto), olds).map((r) => r.value)).toEqual([1, 2, 3]);
  });

  it("a list slot reads as the list of its elements, each with its own producer when a join gathered several", () => {
    const joined = record(
      "join",
      1,
      slotOfScores,
      [
        { vendor: "a", score: 1 },
        { vendor: "b", score: 2 },
      ],
      [],
      { elementProducers: ["writer", "editor"] },
    );
    const view: ScopeView = { scope: { [joined.slot]: joined }, outdatedValues: [] };
    const read = readInput(graph, { fields: [field("scores", listOf(ScoreDto))] }, view).fields
      .scores as ScoreDto[];

    expect(read).toHaveLength(2);
    expect(read[0]).toBeInstanceOf(ScoreDto);
    expect(factsOf(read[1])).toMatchObject({ itemIndex: 1, valueId: `${joined.valueId}[1]` });
    expect(factsOf(read[0])).toMatchObject({ itemIndex: 0 });
    expect(elementProducerOf(joined, 1)).toBe("editor");
    expect(elementProducerOf(record("w", 1, slotOfScores, [], []), 5)).toBe("w");
  });

  it("a polymorphic list reads each element as its own class, by the variant it carries", () => {
    const mixed = record("writer", 1, slotOfMixed, [
      { variant: "ScoreDto", value: { vendor: "a", score: 1 } },
      { variant: "FlagDto", value: { vendor: "b", flag: "f" } },
    ]);
    const view: ScopeView = { scope: { [mixed.slot]: mixed }, outdatedValues: [] };
    const read = readInput(graph, { fields: [field("m", listOf(ScoreDto, FlagDto))] }, view).fields
      .m as object[];
    expect(read[0]).toBeInstanceOf(ScoreDto);
    expect(read[1]).toBeInstanceOf(FlagDto);
    expect(factsOf(read[1])).toMatchObject({ itemIndex: 1 });
  });

  it("a list field whose slot holds no array reads the value as it is", () => {
    const odd = record("writer", 1, slotOfScores, "not an array");
    const view: ScopeView = { scope: { [odd.slot]: odd }, outdatedValues: [] };
    expect(readInput(graph, { fields: [field("s", listOf(ScoreDto))] }, view).fields.s).toBe(
      "not an array",
    );
  });

  it("a value whose producer is no node of the graph carries no facts", () => {
    const stray = record("ghost", 1, slotOfNote, { text: "n" });
    const view: ScopeView = { scope: { [stray.slot]: stray }, outdatedValues: [] };
    const read = readInput(graph, { fields: [field("note", NoteDto)] }, view).fields.note;
    expect(Metadata.has(read as object)).toBe(false);
  });
});

describe("a required field without a value stops the visit", () => {
  it.each([
    ["an optional", optional(listOf(ScoreDto, FlagDto))],
    ["a required", listOf(ScoreDto, FlagDto)],
  ])(
    "#1757: %s list held under a name another locale sorted is never read as absent",
    (_name, shape) => {
      const fields = [{ name: "mixed", shape, ...slotOfField(shape) }] as never;
      const otherwise = "list:oneOf(ScoreDto,FlagDto)";
      const scope = { [otherwise]: record("writer", 1, otherwise, []) };

      expect(slotOfMixed).toBe("list:oneOf(FlagDto,ScoreDto)");
      expect(() =>
        readInput(
          { nodes: new Map() } as never,
          { id: "editor", fields },
          { scope, outdatedValues: [] },
        ),
      ).toThrow(/node editor is held: its required input field mixed has no value/);
    },
  );

  const nodes = new Map([
    [
      "producer",
      {
        id: "producer",
        exits: {
          next: { writes: [write(NoteDto)] },
          cases: new Map([["c", { writes: [write(ScoreDto)] }]]),
          routes: new Map([["r", { writes: [write(NoteDto)] }]]),
          errors: [{ writes: [write(NoteDto)] }],
        },
      },
    ],
    [
      "other",
      {
        id: "other",
        exits: { next: undefined, cases: new Map(), routes: new Map(), errors: [] },
      },
    ],
    [
      "second",
      {
        id: "second",
        exits: {
          next: { writes: [write(ScoreDto), write(NoteDto)] },
          cases: new Map(),
          routes: new Map(),
          errors: [],
        },
      },
    ],
  ]);
  const wired = { nodes } as never;

  it("names the node, the field and the producers the analysis expected, sorted and each once", () => {
    let thrown: unknown;
    try {
      assertInputPresent(wired, { id: "reader", fields: [field("note", NoteDto)] }, noView);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RequiredInputMissingError);
    expect(thrown).toMatchObject({
      node: "reader",
      field: "note",
      producers: ["producer", "second"],
    });
  });

  it("a node with no id is unnamed; a case writer is a producer too; an optional field or a present one passes", () => {
    let thrown: unknown;
    try {
      assertInputPresent(wired, { fields: [field("score", ScoreDto)] }, noView);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ node: "(unnamed)", producers: ["producer", "second"] });

    expect(() => {
      assertInputPresent(wired, { fields: [field("note", optional(NoteDto))] }, noView);
    }).not.toThrow();
    const there = record("producer", 1, slotOfNote, {});
    expect(() => {
      assertInputPresent(
        wired,
        { fields: [field("note", NoteDto)] },
        { scope: { [there.slot]: there }, outdatedValues: [] },
      );
    }).not.toThrow();
  });

  it("nothing writes a slot: no producers", () => {
    let thrown: unknown;
    try {
      assertInputPresent(wired, { id: "r", fields: [field("m", listOf(ScoreDto))] }, noView);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ producers: [] });
  });
});

describe("whether an output shape is a list", () => {
  it("a list is, a class, an optional, a oneOf and what is no shape are not", () => {
    expect(isListOutput(listOf(ScoreDto))).toBe(true);
    expect(isListOutput(ScoreDto)).toBe(false);
    expect(isListOutput(optional(ScoreDto))).toBe(false);
    expect(isListOutput({ kind: Wrapper.OneOf })).toBe(false);
    expect(isListOutput(null)).toBe(false);
    expect(isListOutput("list")).toBe(false);
    expect(isListOutput({ kind: "list" })).toBe(true);
    expect(isListOutput({ notKind: Wrapper.List })).toBe(false);
  });
});

describe("the cascade of a write", () => {
  const a = record("writer", 1, "A", "a");
  const b = record("writer", 2, "B", "b", [a.valueId]);
  const c = record("writer", 3, "C", "c", [b.valueId]);
  const d = record("writer", 4, "D", "d");
  const scope: ScopeRecords = { A: a, B: b, C: c, D: d };

  it("a rewrite outdates the value it replaces and everything built from it, in the order of the report, by the one trigger", () => {
    const a2 = record("writer", 5, "A", "a2");
    const out = writeAndOutdate(scope, { A: a2 });

    expect(Object.keys(out.scope).sort()).toEqual(["A", "D"]);
    expect(out.outdated.map((r) => [r.valueId, r.outdated.reason])).toEqual([
      [a.valueId, "replaced"],
      [b.valueId, "built-from-replaced"],
      [c.valueId, "built-from-replaced"],
    ]);
    expect(out.outdated.every((r) => r.outdated.byValueId === a2.valueId)).toBe(true);
    expect(out.cascades).toHaveLength(1);
    expect(out.cascades[0]?.trigger.valueId).toBe(a2.valueId);
    expect(out.cascades[0]?.outdated).toHaveLength(3);
  });

  it("a write that replaces nothing outdates nothing and has no cascade", () => {
    const e = record("writer", 6, "E", "e");
    const out = writeAndOutdate(scope, { E: e });
    expect(out.outdated).toEqual([]);
    expect(out.cascades).toEqual([]);
    expect(Object.keys(out.scope).sort()).toEqual(["A", "B", "C", "D", "E"]);
  });

  it("the replaced value of a slot is outdated even when no other value is built from it", () => {
    const d2 = record("writer", 7, "D", "d2");
    const out = writeAndOutdate(scope, { D: d2 });
    expect(out.outdated.map((r) => r.valueId)).toEqual([d.valueId]);
    expect(out.scope.D).toBe(d2);
  });

  it("the new value keeps only the sources still current after its write", () => {
    const b2 = record("writer", 8, "B", "b2", [a.valueId, d.valueId, "gone"]);
    const out = writeAndOutdate(scope, { B: b2 });
    expect(out.scope.B?.builtFrom).toEqual([a.valueId, d.valueId]);
    // a record whose every source is live is the same record
    const keep = record("writer", 9, "B", "b3", [a.valueId]);
    expect(writeAndOutdate(scope, { B: keep }).scope.B).toBe(keep);
  });

  it("two writes at once: each is the trigger of its own cascade, the reasons and the roots by trigger", () => {
    const a2 = record("writer", 10, "A", "a2");
    const d2 = record("writer", 10, "D", "d2");
    const out = writeAndOutdate(scope, { D: d2, A: a2 });
    expect(out.cascades.map((x) => x.trigger.valueId)).toEqual([a2.valueId, d2.valueId].sort());
    const byTrigger = new Map(out.cascades.map((x) => [x.trigger.valueId, x.outdated.length]));
    expect(byTrigger.get(a2.valueId)).toBe(3);
    expect(byTrigger.get(d2.valueId)).toBe(1);
    // the root of a value reached by two causes is the first trigger's
    const e = record("writer", 11, "E", "e", [a.valueId, d.valueId]);
    const both = writeAndOutdate({ ...scope, E: e }, { D: d2, A: a2 });
    expect(both.outdated.find((r) => r.valueId === e.valueId)?.outdated.byValueId).toBe(
      [a2, d2].map((r) => r.valueId).sort()[0],
    );
  });

  it("a value replaced by its own write is outdated by that write, even when it was built from another replaced value", () => {
    const oldA = record("writer", 1, "A", "a");
    const oldB = record("writer", 2, "B", "b", [oldA.valueId]);
    const newA = record("writer", 3, "A", "a2");
    const newB = record("writer", 3, "B", "b2");
    const out = writeAndOutdate({ A: oldA, B: oldB }, { A: newA, B: newB });
    expect(out.outdated.map((r) => [r.valueId, r.outdated.byValueId, r.outdated.reason])).toEqual([
      [oldA.valueId, newA.valueId, "replaced"],
      [oldB.valueId, newB.valueId, "replaced"],
    ]);
  });

  it("the twins of a written slot are outdated: a slice of a polymorphic list and the list it is part of", () => {
    const mixed = record("writer", 1, slotOfMixed, []);
    const slice = record("writer", 1, slotOfField(listOf(ScoreDto)).slot, []);
    const wide = record("writer", 2, slotOfMixed, [1]);
    const out = writeAndOutdate(
      { [mixed.slot]: mixed, [slice.slot]: slice },
      { [wide.slot]: wide },
    );
    expect(out.outdated.map((r) => r.valueId).sort()).toEqual(
      [mixed.valueId, slice.valueId].sort(),
    );
    // the slice's value has nothing to do with the twin of a slot that is no slice
    const unrelated = record("writer", 3, slotOfNote, 1);
    const alone = writeAndOutdate({ [unrelated.slot]: unrelated }, { [wide.slot]: wide });
    expect(alone.outdated).toEqual([]);
  });
});

describe("where a value came from", () => {
  it("a value of a producer the graph has not is untracked; one is tracked with its slot, visit and component", () => {
    expect(metadataOf(graph, noView, record("ghost", 1, "S", 1), "ghost")).toBeUndefined();
    const meta = metadataOf(graph, noView, record("writer", 7, "S", 1), "writer");
    expect(meta).toMatchObject({
      valueId: "writer:7/S",
      slot: "S",
      createdBy: WriterAgent,
      visitNumber: 7,
    });
    expect(Object.keys(meta ?? {})).not.toContain("itemIndex");
    expect(Object.isFrozen(meta)).toBe(true);
  });

  it("an item has its index in its id and in its facts", () => {
    const meta = metadataOf(graph, noView, record("writer", 1, "S", 1), "writer", 0);
    expect(meta).toMatchObject({ valueId: "writer:1/S[0]", itemIndex: 0 });
  });

  it("the visit is read from the id and is 1 when the id has none", () => {
    expect(metadataOf(graph, noView, record("writer", 12, "S", 1), "writer")?.visitNumber).toBe(12);
    const odd = { ...record("writer", 1, "S", 1), valueId: "writer:x/S" };
    expect(metadataOf(graph, noView, odd, "writer")?.visitNumber).toBe(1);
  });

  it("the parents are the facts of the values it was built from, current or outdated; one that is not found or has no producer is left out; the list is frozen and resolved once", () => {
    const parent = record("writer", 1, "P", 1);
    const gone = outdatedOf(record("editor", 2, "Q", 2));
    const stray = record("ghost", 1, "R", 3);
    const child = record("editor", 3, "S", 4, [
      parent.valueId,
      gone.valueId,
      stray.valueId,
      "nowhere",
    ]);
    const view: ScopeView = {
      scope: { P: parent, R: stray },
      outdatedValues: [gone],
    };
    const meta = metadataOf(graph, view, child, "editor");
    expect(meta?.parents.map((p) => p.valueId)).toEqual([parent.valueId, gone.valueId]);
    expect(Object.isFrozen(meta?.parents)).toBe(true);
    expect(meta?.parents).toBe(meta?.parents);
  });

  it("the parents of a parent are its own facts, a grandparent included", () => {
    const grand = record("writer", 1, "G", 0);
    const parent = record("editor", 2, "P", 1, [grand.valueId]);
    const child = record("writer", 3, "S", 2, [parent.valueId]);
    const view: ScopeView = { scope: { G: grand, P: parent }, outdatedValues: [] };
    const meta = metadataOf(graph, view, child, "writer");
    expect(meta?.parents[0]?.parents.map((p) => p.valueId)).toEqual([grand.valueId]);
  });
});

describe("the class a value is of", () => {
  it("the variant a oneOf gave, when the graph knows it, else the shape's own class", () => {
    expect(classOfValue(graph, undefined, "ScoreDto")).toBe(ScoreDto);
    expect(classOfValue(graph, NoteDto, "ScoreDto")).toBe(ScoreDto);
    expect(classOfValue(graph, NoteDto, "UnknownDto")).toBe(NoteDto);
    expect(classOfValue(graph, NoteDto, undefined)).toBe(NoteDto);
    expect(classOfValue(graph, undefined, undefined)).toBeUndefined();
    expect(classOfValue(graph, undefined, "UnknownDto")).toBeUndefined();
  });

  it("a historyOf names its class, an optional the inner one without the variant, a list of one class that class, a polymorphic one none", () => {
    expect(classOfValue(graph, historyOf(NoteDto), undefined)).toBe(NoteDto);
    expect(classOfValue(graph, optional(NoteDto), undefined)).toBe(NoteDto);
    expect(classOfValue(graph, optional(NoteDto), "ScoreDto")).toBe(ScoreDto);
    expect(classOfValue(graph, listOf(NoteDto), undefined)).toBe(NoteDto);
    expect(classOfValue(graph, listOf(ScoreDto, FlagDto), undefined)).toBeUndefined();
  });

  it("a value is hydrated to the class, and stays as it is when no class is named", () => {
    const plain = { text: "n" };
    expect(hydratedValue(graph, NoteDto, plain, undefined)).toBeInstanceOf(NoteDto);
    expect(hydratedValue(graph, listOf(ScoreDto, FlagDto), plain, undefined)).toBe(plain);
  });
});

describe("a value a test gives, as the flow would hand it", () => {
  it("nothing and null stay; a class makes an instance; an optional is read through; a history stays", () => {
    expect(hydratedForShape(NoteDto, undefined)).toBeUndefined();
    expect(hydratedForShape(NoteDto, null)).toBeNull();
    expect(hydratedForShape(NoteDto, { text: "n" })).toBeInstanceOf(NoteDto);
    expect(hydratedForShape(optional(NoteDto), { text: "n" })).toBeInstanceOf(NoteDto);
    const history = { current: { text: "n" }, previous: [] };
    expect(hydratedForShape(historyOf(NoteDto), history)).toBe(history);
    expect(hydratedForShape(optional(NoteDto), undefined)).toBeUndefined();
  });

  it("a list of one class hydrates each item; of several, each by its strict schema; one that fits none stays; a value that is no list stays", () => {
    const one = hydratedForShape(listOf(NoteDto), [{ text: "a" }, { text: "b" }]) as object[];
    expect(one.every((item) => item instanceof NoteDto)).toBe(true);

    const items = hydratedForShape(listOf(ScoreDto, FlagDto), [
      { vendor: "a", score: 1 },
      { vendor: "b", flag: "f" },
      { unknown: true },
    ]) as object[];
    expect(items[0]).toBeInstanceOf(ScoreDto);
    expect(items[1]).toBeInstanceOf(FlagDto);
    expect(items[2]).toEqual({ unknown: true });
    expect(Object.getPrototypeOf(items[2])).toBe(Object.prototype);

    const notList = { text: "x" };
    expect(hydratedForShape(listOf(NoteDto), notList)).toBe(notList);
  });

  it("the facts a test stated about a value stay on its hydrated copy; a value with none, or one that is its own instance, is not tracked", () => {
    const stated = Metadata.with({ text: "n" }, { createdBy: WriterAgent, visitNumber: 5 });
    const copy = hydratedForShape(NoteDto, stated);
    expect(copy).toBeInstanceOf(NoteDto);
    expect(copy).not.toBe(stated);
    expect(Metadata.createdBy(copy as object)).toBe(WriterAgent);
    expect(factsOf(copy)?.visitNumber).toBe(5);

    const plain = hydratedForShape(NoteDto, { text: "n" });
    expect(Metadata.has(plain as object)).toBe(false);

    const itemStated = Metadata.with({ text: "i" }, { createdBy: EditorAgent });
    const [item] = hydratedForShape(listOf(NoteDto), [itemStated]) as object[];
    expect(item).toBeInstanceOf(NoteDto);
    expect(Metadata.createdBy(item ?? {})).toBe(EditorAgent);

    const own = Object.assign(new NoteDto(), { text: "own" });
    expect(hydratedForShape(NoteDto, own)).toBe(own);
    // a primitive for a class is as it is
    expect(hydratedForShape(NoteDto, "text")).toBe("text");
    const [prim] = hydratedForShape(listOf(NoteDto), ["x"]) as unknown[];
    expect(prim).toBe("x");
  });
});

describe("what a read is built from, in order", () => {
  it("what was read is sorted by value id, not left in the order of the fields", () => {
    const a = record("writer", 1, slotOfNote, { text: "n" });
    const b = record("editor", 2, slotOfScore, { vendor: "v", score: 4 });
    const view: ScopeView = { scope: { [a.slot]: a, [b.slot]: b }, outdatedValues: [] };
    const input = readInput(
      graph,
      { fields: [field("note", NoteDto), field("score", ScoreDto)] },
      view,
    );
    // the fields come in the order writer, editor: the ids are not in that order
    expect(a.valueId > b.valueId).toBe(true);
    expect(input.read).toEqual([b.valueId, a.valueId]);
  });

  it("the producers the analysis expected are sorted by id, not left in the order of the graph's nodes", () => {
    const nodes = new Map(
      ["zeta", "alpha", "mid"].map((id) => [
        id,
        {
          id,
          exits: {
            next: { writes: [write(NoteDto)] },
            cases: new Map(),
            routes: new Map(),
            errors: [],
          },
        },
      ]),
    );
    let thrown: unknown;
    try {
      assertInputPresent(
        { nodes } as never,
        { id: "reader", fields: [field("note", NoteDto)] },
        noView,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ producers: ["alpha", "mid", "zeta"] });
  });
});

describe("the class of a value a test gave, by the shape", () => {
  it("a list of one class hydrates an item that fits no schema of it; a history keeps even a list as it is", () => {
    const [item] = hydratedForShape(listOf(NoteDto), [{ unrelated: 1 }]) as object[];
    expect(item).toBeInstanceOf(NoteDto);
    const list = [{ text: "n" }];
    expect(hydratedForShape(historyOf(NoteDto), list)).toBe(list);
  });
});

describe("where a value came from: the facts of a value (Metadata)", () => {
  const facts = (valueId: string, parents: readonly ValueMetadata[] = []): ValueMetadata => ({
    valueId,
    slot: "s",
    createdBy: WriterAgent,
    visitNumber: 1,
    parents,
  });

  it("a value stated with nothing but its creator is its first visit, in the slot `value`, with no parents and no item index", () => {
    const stated = Metadata.with({ text: "n" }, { createdBy: WriterAgent });
    const meta = Metadata.of(stated);
    expect(meta).toEqual({
      valueId: "WriterAgent:1/value",
      slot: "value",
      createdBy: WriterAgent,
      visitNumber: 1,
      parents: [],
    });
    expect("itemIndex" in meta).toBe(false);
    expect(Object.isFrozen(meta)).toBe(true);
    expect(Object.isFrozen(meta.parents)).toBe(true);
  });

  it("every stated option is kept, an item index of 0 too", () => {
    const meta = Metadata.of(
      Metadata.with(
        { text: "n" },
        { createdBy: EditorAgent, visitNumber: 4, slot: "sl", valueId: "id-1", itemIndex: 0 },
      ),
    );
    expect(meta).toMatchObject({ valueId: "id-1", slot: "sl", visitNumber: 4, itemIndex: 0 });
    expect(
      Metadata.of(Metadata.with({ text: "n" }, { createdBy: EditorAgent, itemIndex: 2 })).itemIndex,
    ).toBe(2);
  });

  it("the parents stated are the facts of a tracked value or a record of facts; what is neither is left out", () => {
    const tracked = Metadata.with({ text: "p" }, { createdBy: EditorAgent, valueId: "tracked" });
    const raw = facts("raw");
    const parents = [
      tracked,
      raw,
      {},
      { valueId: "no-creator" },
      { createdBy: WriterAgent },
      null,
      "valueId createdBy",
      { text: "plain" },
    ] as never;
    const meta = Metadata.of(Metadata.with({ text: "n" }, { createdBy: WriterAgent, parents }));
    expect(meta.parents.map((parent) => parent.valueId)).toEqual(["tracked", "raw"]);
    expect(meta.parents[1]).toBe(raw);
  });

  it("who gave a value is its creator's class; a value nobody tracked has no facts and no creator", () => {
    const stated = Metadata.with({ text: "n" }, { createdBy: EditorAgent });
    expect(Metadata.createdBy(stated)).toBe(EditorAgent);
    expect(Metadata.createdBy({ text: "n" })).toBeUndefined();
    expect(Metadata.of({ text: "n" })).toBeUndefined();
    expect(Metadata.has({ text: "n" })).toBe(false);
    expect(Metadata.has(stated)).toBe(true);
  });

  it("the ancestors are every value it was built from, nearest first, each once, grandparents included", () => {
    let rootReads = 0;
    const root = {
      ...facts("root"),
      get parents(): readonly ValueMetadata[] {
        rootReads += 1;
        return [];
      },
    } as ValueMetadata;
    const left = facts("left", [root]);
    const right = facts("right", [root]);
    const top = facts("top", [left]);
    const value = Metadata.with({ text: "n" }, { createdBy: WriterAgent, parents: [top, right] });
    expect(Metadata.ancestors(value).map((ancestor) => ancestor.valueId)).toEqual([
      "top",
      "right",
      "left",
      "root",
    ]);
    // the diamond's root is walked on once, not once per way to it
    expect(rootReads).toBe(1);
    expect(Metadata.ancestors({ text: "plain" })).toEqual([]);
    expect(Metadata.ancestors(Metadata.with({ text: "n" }, { createdBy: WriterAgent }))).toEqual(
      [],
    );
  });

  it("an array and a function can be tracked like an object; null and a primitive never are", () => {
    const meta = facts("m");
    const list = [1, 2];
    const tracked = trackValue(list, meta);
    expect(tracked).toBe(list);
    expect(Metadata.of(list)).toBe(meta);
    const fn = () => 1;
    expect(trackValue(fn, meta)).toBe(fn);
    expect(Metadata.of(fn)).toBe(meta);
    expect(trackValue(null, meta)).toBeNull();
    expect(trackValue("text", meta)).toBe("text");
    expect(trackValue(7, meta)).toBe(7);
    const nothing: unknown = trackValue(undefined as unknown, meta);
    expect(nothing).toBeUndefined();
    expect(Metadata.has(null as never)).toBe(false);
    expect(Metadata.has("valueId" as never)).toBe(false);
  });

  it("a value tracked again with the same id keeps being itself; with another id it is copied, and the first keeps its facts", () => {
    const first = facts("one");
    const value = { text: "n" };
    expect(trackValue(value, first)).toBe(value);
    expect(trackValue(value, facts("one"))).toBe(value);
    expect(factsOf(value)?.valueId).toBe("one");

    const other = trackValue(value, facts("two"));
    expect(other).not.toBe(value);
    expect(other).toEqual(value);
    expect(factsOf(other)?.valueId).toBe("two");
    expect(factsOf(value)?.valueId).toBe("one");
  });

  it("no facts: a tracked value stays as it is with the facts it has, a plain one stays plain", () => {
    const value = Metadata.with({ text: "n" }, { createdBy: WriterAgent, valueId: "kept" });
    expect(trackValue(value, undefined)).toBe(value);
    expect(factsOf(value)?.valueId).toBe("kept");
    const plain = { text: "p" };
    expect(trackValue(plain, undefined)).toBe(plain);
    expect(Metadata.has(plain)).toBe(false);
  });
});
