import { describe, expect, it } from "vitest";
import { listOf, optional } from "../../../src/flow/dto-wrappers.js";
import { runDataflow, type Dataflow } from "../../../src/flow/analyse/dataflow.js";
import type { ResolvedField } from "../../../src/flow/analyse/fields.js";
import {
  EdgeKind,
  valueWrite,
  type FlowEdge,
  type FlowGraph,
  type FlowLaunch,
  type FlowNode,
  type ValueWrite,
} from "../../../src/flow/analyse/flow-graph.js";
import type { JoinGroup } from "../../../src/flow/analyse/join-groups.js";
import { branchOutdatingRules } from "../../../src/flow/analyse/rules/branch-outdating.js";
import type { AnalysisContext } from "../../../src/flow/analyse/rules/context.js";
import { dataInputRules } from "../../../src/flow/analyse/rules/data-inputs.js";
import { dataOutputRules } from "../../../src/flow/analyse/rules/data-outputs.js";
import { outdatedRules } from "../../../src/flow/analyse/rules/outdated.js";
import { leftOutHint } from "../../../src/flow/analyse/rules/quorum-inputs.js";
import {
  slotOfField,
  SlotStatus,
  type AbstractScope,
  type SlotKey,
  type SlotState,
} from "../../../src/flow/analyse/scope.js";
import { withSlices } from "../../../src/flow/analyse/slices.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { OfferDraftDto, OfferSentDto, ShortlistDto, ProfileDto } from "../fixtures/dtos.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { edge, graphOf } from "./graph-fixture.js";

/**
 * #1457 (shard `flow-data`): the rules over the data-flow engine on hand-built graphs — the messages word for word, who
 * they name, what they leave alone.
 */

const name = (text: string): ComponentName => text as ComponentName;
const slot = (text: string): SlotKey => text as SlotKey;

const nodeOf = (text: string, kind: ComponentKind = ComponentKind.Action): FlowNode =>
  ({ name: name(text), kind, declaration: { kind, options: {} } }) as never;

const fieldOf = (
  field: string,
  shape: ResolvedField["shape"],
  more: Partial<ResolvedField> = {},
): ResolvedField => ({
  name: field,
  label: field,
  shape,
  ...slotOfField(shape),
  isPassThrough: false,
  ...more,
});

const write = (shape: ValueWrite["shape"], isCase = false): ValueWrite => valueWrite(shape, isCase);

const edgeWith = (
  from: string,
  to: string,
  writes: readonly ValueWrite[],
  more: Partial<FlowEdge> = {},
): FlowEdge => ({ ...edge(from, to), writes, ...more });

const launchOf = (launcher: string, branches: readonly string[]): FlowLaunch =>
  ({
    launcher: name(launcher),
    call: "inParallel",
    form: "in-parallel",
    branches: branches.map((node) => ({
      node: name(node),
      copies: 1,
      kind: ComponentKind.Action,
      skip: [],
      isOptional: false,
      alwaysRuns: true,
    })),
    listed: branches.map(name),
    isRouterLaunch: false,
  }) as never;

const groupOf = (
  at: string,
  producers: readonly string[],
  shape: JoinGroup["shape"],
  isSeveral = false,
): JoinGroup => ({ slot: slot(at), producers: producers.map(name), isSeveral, shape });

const joinEdge = (
  from: string,
  to: string,
  launch: FlowLaunch,
  values: readonly ValueWrite[],
  groups: readonly JoinGroup[],
  writes: readonly ValueWrite[] = [],
): FlowEdge => ({
  ...edge(from, to, EdgeKind.Join),
  writes,
  launch,
  join: { launch, values, groups },
});

function contextOf(
  graph: FlowGraph,
  fields: Readonly<Record<string, readonly ResolvedField[]>> = {},
  walked: { readonly launches: readonly FlowLaunch[] } = { launches: [] },
  dataflow?: Dataflow,
): AnalysisContext {
  const byNode = new Map(Object.entries(fields).map(([node, list]) => [name(node), list]));
  return {
    graph,
    fields: byNode,
    walked,
    dataflow: dataflow ?? runDataflow(graph, byNode),
  } as never;
}

const stateOf = (
  status: SlotStatus,
  more: Partial<Pick<SlotState, "producers" | "builtFrom" | "count">> = {},
): SlotState => ({ status, producers: [], builtFrom: [], count: 1, ...more });

const scopeOf = (entries: Readonly<Record<string, SlotState>>): AbstractScope =>
  new Map(Object.entries(entries).map(([key, value]) => [slot(key), value]));

/** A dataflow of hand-written states: node → the scopes that reach it. */
function dataflowOf(
  graph: FlowGraph,
  fields: ReadonlyMap<ComponentName, readonly ResolvedField[]>,
  states: Readonly<Record<string, readonly AbstractScope[]>>,
): Dataflow {
  const real = runDataflow(graph, fields);
  return {
    provenance: real.provenance,
    scopes: new Map(
      Object.entries(states).map(([node, scopes]) => [
        name(node),
        {
          isTooLarge: false,
          states: new Map(
            scopes.map((scope, index) => [
              String(index),
              { scope, key: String(index), depth: index },
            ]),
          ),
        },
      ]),
    ),
  };
}

/** The same states, the scopes of one node past the limit. */
function withTooLarge(flow: Dataflow, node: string): Dataflow {
  const found = flow.scopes.get(name(node));
  if (found === undefined) throw new TypeError(`${node} has no states`);
  return {
    ...flow,
    scopes: new Map([...flow.scopes, [name(node), { ...found, isTooLarge: true }]]),
  };
}

describe("[input.*] on the abstract scopes: what a field finds", () => {
  const several = [write(OfferDraftDto), write(OfferDraftDto)];

  it("says which producer brings several values of a class on one path", () => {
    const graph = graphOf(
      [nodeOf("start"), nodeOf("reader")],
      [edgeWith("start", "reader", several)],
      ["start"],
    );
    const found = dataInputRules(
      contextOf(graph, {
        reader: [fieldOf("draft", OfferDraftDto, { label: "reader.draft (OfferDraftDto)" })],
      }),
    );
    expect(found).toEqual([
      {
        code: "input.several-on-path",
        message:
          "reader.draft (OfferDraftDto): start brings 2 values on the path start → reader — declare listOf(OfferDraftDto), or give the values different classes",
        nodes: ["reader"],
      },
    ]);
  });

  it("names every producer of several values the branches of a join bring into one slot", () => {
    const launch = launchOf("launcher", ["w-a", "w-b"]);
    const graph = graphOf(
      [nodeOf("start"), nodeOf("launcher"), nodeOf("reader")],
      [
        edgeWith("start", "launcher", []),
        joinEdge(
          "launcher",
          "reader",
          launch,
          [write(OfferDraftDto), write(OfferDraftDto)],
          [groupOf("OfferDraftDto", ["w-a", "w-b"], OfferDraftDto)],
        ),
      ],
      ["start"],
    );
    const found = dataInputRules(
      contextOf(graph, {
        reader: [fieldOf("draft", OfferDraftDto, { label: "reader.draft (OfferDraftDto)" })],
      }),
    );
    expect(found.map((one) => one.message)).toEqual([
      "reader.draft (OfferDraftDto): w-a, w-b brings 2 values on the path start → launcher → reader — declare listOf(OfferDraftDto), or give the values different classes",
    ]);
  });

  it("names a join's list of several values a single field cannot take", () => {
    const launch = launchOf("launcher", ["w-b", "w-a"]);
    const list = listOf(OfferDraftDto);
    const graph = graphOf(
      [nodeOf("start"), nodeOf("launcher"), nodeOf("reader")],
      [
        edgeWith("start", "launcher", []),
        joinEdge(
          "launcher",
          "reader",
          launch,
          [write(list)],
          [groupOf("list:OfferDraftDto", ["w-a", "w-b"], list, true)],
        ),
      ],
      ["start"],
    );
    const found = dataInputRules(
      contextOf(graph, {
        reader: [fieldOf("draft", OfferDraftDto, { label: "reader.draft (OfferDraftDto)" })],
      }),
    );
    expect(found).toEqual([
      {
        code: "input.several-on-path",
        message:
          "reader.draft (OfferDraftDto): w-a, w-b brings several OfferDraftDto values on the path start → launcher → reader — declare listOf(OfferDraftDto), or give the values different classes",
        nodes: ["reader"],
      },
    ]);
  });

  it("takes a list, a history and a one-value join as they are", () => {
    const launch = launchOf("launcher", ["w-a"]);
    const list = listOf(OfferDraftDto);
    const graph = graphOf(
      [nodeOf("start"), nodeOf("launcher"), nodeOf("one"), nodeOf("many")],
      [
        edgeWith("start", "launcher", []),
        joinEdge(
          "launcher",
          "many",
          launch,
          [write(list)],
          [groupOf("list:OfferDraftDto", ["w-a"], list, true)],
        ),
        joinEdge(
          "launcher",
          "one",
          launch,
          [write(OfferSentDto)],
          [groupOf("OfferSentDto", ["w-a"], OfferSentDto)],
        ),
      ],
      ["start"],
    );
    expect(
      dataInputRules(
        contextOf(graph, {
          many: [fieldOf("all", list)],
          one: [fieldOf("sent", OfferSentDto)],
        }),
      ),
    ).toEqual([]);
  });

  it("names the fields that read one value, two as 'two', more as their number", () => {
    const graph = graphOf(
      [nodeOf("start"), nodeOf("two-reader"), nodeOf("three-reader")],
      [
        edgeWith("start", "two-reader", [write(OfferDraftDto)]),
        edgeWith("start", "three-reader", [write(OfferDraftDto)]),
      ],
      ["start"],
    );
    const found = dataInputRules(
      contextOf(graph, {
        "two-reader": [fieldOf("first", OfferDraftDto), fieldOf("second", optional(OfferDraftDto))],
        "three-reader": [
          fieldOf("a", OfferDraftDto),
          fieldOf("b", OfferDraftDto),
          fieldOf("c", OfferDraftDto),
        ],
      }),
    );
    expect(found).toEqual([
      {
        code: "flow.ambiguous-field",
        message:
          "two-reader has two OfferDraftDto fields (first, second) — they read the same value; read it in one field (historyOf(OfferDraftDto) gives the earlier versions too)",
        nodes: ["two-reader"],
      },
      {
        code: "flow.ambiguous-field",
        message:
          "three-reader has 3 OfferDraftDto fields (a, b, c) — they read the same value; read it in one field (historyOf(OfferDraftDto) gives the earlier versions too)",
        nodes: ["three-reader"],
      },
    ]);
  });

  it("says an optional field no path fills is never produced", () => {
    const graph = graphOf(
      [nodeOf("start"), nodeOf("reader")],
      [edgeWith("start", "reader", [])],
      ["start"],
    );
    expect(
      dataInputRules(
        contextOf(graph, {
          reader: [
            fieldOf("maybe", optional(OfferDraftDto), {
              label: "reader.maybe (optional(OfferDraftDto))",
            }),
          ],
        }),
      ),
    ).toEqual([
      {
        code: "input.never-produced",
        message:
          "reader.maybe (optional(OfferDraftDto)) is optional, but no path into reader produces it — return OfferDraftDto on a path into reader, or remove the field",
        nodes: ["reader"],
      },
    ]);
  });

  it("says a required field no path fills is not produced, with the path", () => {
    const graph = graphOf(
      [nodeOf("start"), nodeOf("reader")],
      [edgeWith("start", "reader", [])],
      ["start"],
    );
    expect(
      dataInputRules(
        contextOf(graph, {
          reader: [fieldOf("draft", OfferDraftDto, { label: "reader.draft (OfferDraftDto)" })],
        }),
      ).map((found) => found.message),
    ).toEqual(["reader.draft (OfferDraftDto) is not produced on the path start → reader"]);
  });

  it("past the limit names the slots that multiply the scopes, the first one rejected too", () => {
    const dtos = Array.from({ length: 13 }, (_, index) => {
      const dto = class {
        readonly marker = true;
      };
      Object.defineProperty(dto, "name", { value: `Opt${String(index)}Dto` });
      return dto;
    });
    const optionals = dtos.map((dto) => write(optional(dto as never)));
    const graph = graphOf(
      [nodeOf("start"), nodeOf("wide")],
      [edgeWith("start", "wide", optionals)],
      ["start"],
    );
    const found = dataInputRules(contextOf(graph));
    const slots = dtos.map((dto) => dto.name).sort();
    expect(found).toEqual([
      {
        code: "flow.analysis-too-large",
        message: `wide is reached with more than 4096 path scopes — the slots ${slots.join(", ")} multiply them; move a branch into a child workflow (agboss generate workflow …)`,
        nodes: ["wide"],
      },
    ]);
  });
});

describe("[input.outdated-on-path] says why", () => {
  const reader = (label = "reader.note (NoteDto)"): ResolvedField =>
    fieldOf("note", OfferSentDto, { label });
  const base = () => {
    const graph = graphOf(
      [nodeOf("start"), nodeOf("maker"), nodeOf("renewer"), nodeOf("reader"), nodeOf("other")],
      [
        edgeWith("start", "maker", [write(OfferDraftDto)]),
        edgeWith("maker", "renewer", [write(OfferSentDto)]),
        edgeWith("renewer", "other", [write(ProfileDto)]),
        edgeWith("renewer", "reader", [write(OfferDraftDto)]),
      ],
      ["start"],
    );
    return graph;
  };

  it("names what the value was built from and who replaced it", () => {
    const fields = {
      maker: [fieldOf("draft", OfferDraftDto)],
      reader: [reader()],
    };
    expect(outdatedRules(contextOf(base(), fields))).toEqual([
      {
        code: "input.outdated-on-path",
        message:
          "reader.note (NoteDto) is outdated on the path start → maker → renewer → reader (built from OfferDraftDto, replaced by renewer) — renew it on that path before reader, or read it before it is outdated",
        nodes: ["reader"],
      },
    ]);
  });

  it("names the replaced value behind a chain of values built from each other", () => {
    const graph = graphOf(
      [nodeOf("start"), nodeOf("maker"), nodeOf("second"), nodeOf("renewer"), nodeOf("reader")],
      [
        edgeWith("start", "maker", [write(OfferDraftDto)]),
        edgeWith("maker", "second", [write(OfferSentDto)]),
        edgeWith("second", "renewer", [write(ProfileDto)]),
        edgeWith("renewer", "reader", [write(OfferDraftDto)]),
      ],
      ["start"],
    );
    const found = outdatedRules(
      contextOf(graph, {
        maker: [fieldOf("draft", OfferDraftDto)],
        second: [fieldOf("sent", OfferSentDto)],
        reader: [fieldOf("profile", ProfileDto, { label: "reader.profile (ProfileDto)" })],
      }),
    );
    expect(found.map((one) => one.message)).toEqual([
      "reader.profile (ProfileDto) is outdated on the path start → maker → second → renewer → reader (built from OfferSentDto, outdated when renewer replaced OfferDraftDto) — renew it on that path before reader, or read it before it is outdated",
    ]);
  });

  it("names the last step that outdated the value, when it was outdated and renewed before", () => {
    const graph = graphOf(
      [
        nodeOf("start"),
        nodeOf("maker"),
        nodeOf("r-one"),
        nodeOf("w"),
        nodeOf("r-three"),
        nodeOf("reader"),
      ],
      [
        edgeWith("start", "maker", [write(OfferDraftDto)]),
        edgeWith("maker", "r-one", [write(OfferSentDto)]),
        edgeWith("r-one", "w", [write(OfferDraftDto)]),
        edgeWith("w", "r-three", [write(OfferSentDto)]),
        edgeWith("r-three", "reader", [write(OfferDraftDto)]),
      ],
      ["start"],
    );
    const found = outdatedRules(
      contextOf(graph, {
        maker: [fieldOf("draft", OfferDraftDto)],
        w: [fieldOf("draft", OfferDraftDto)],
        reader: [reader()],
      }),
    );
    expect(found.map((one) => one.message)).toEqual([
      "reader.note (NoteDto) is outdated on the path start → maker → r-one → w → r-three → reader (built from OfferDraftDto, replaced by r-three) — renew it on that path before reader, or read it before it is outdated",
    ]);
  });

  it("finds the step of a state that came from the second of an edge's scopes", () => {
    // the edge's optional write gives two scopes; only the one with the new value outdates the field
    const graph = graphOf(
      [nodeOf("start"), nodeOf("maker"), nodeOf("renewer"), nodeOf("reader")],
      [
        edgeWith("start", "maker", [write(OfferDraftDto)]),
        edgeWith("maker", "renewer", [write(OfferSentDto)]),
        edgeWith("renewer", "reader", [write(optional(OfferDraftDto))]),
      ],
      ["start"],
    );
    const found = outdatedRules(
      contextOf(graph, {
        maker: [fieldOf("draft", OfferDraftDto)],
        reader: [reader()],
      }),
    );
    expect(found.map((one) => one.message)).toEqual([
      "reader.note (NoteDto) is outdated on the path start → maker → renewer → reader (built from OfferDraftDto, replaced by renewer) — renew it on that path before reader, or read it before it is outdated",
    ]);
  });

  it("leaves a child workflow, an unreached node and one past the limit to their own rules", () => {
    const edges = [
      edgeWith("start", "maker", [write(OfferDraftDto)]),
      edgeWith("maker", "renewer", [write(OfferSentDto)]),
      edgeWith("renewer", "child", [write(OfferDraftDto)]),
      edgeWith("renewer", "reader", [write(OfferDraftDto)]),
    ];
    const graph = graphOf(
      [
        nodeOf("start"),
        nodeOf("maker"),
        nodeOf("renewer"),
        nodeOf("child", ComponentKind.Workflow),
        nodeOf("reader"),
      ],
      edges,
      ["start"],
    );
    const fields = {
      maker: [fieldOf("draft", OfferDraftDto)],
      child: [reader("child.note (NoteDto)")],
      reader: [reader()],
      unreached: [reader("unreached.note (NoteDto)")],
    };
    const context = contextOf(graph, fields);
    expect(outdatedRules(context).map((one) => one.nodes)).toEqual([["reader"]]);

    const tooLarge = withTooLarge(context.dataflow, "reader");
    expect(outdatedRules({ ...context, dataflow: tooLarge })).toEqual([]);
  });

  it("checks a node the graph has no record of like any other", () => {
    const graph = graphOf(
      [nodeOf("start"), nodeOf("maker"), nodeOf("renewer")],
      [
        edgeWith("start", "maker", [write(OfferDraftDto)]),
        edgeWith("maker", "renewer", [write(OfferSentDto)]),
        edgeWith("renewer", "ghost", [write(OfferDraftDto)]),
      ],
      ["start"],
    );
    const found = outdatedRules(
      contextOf(graph, { maker: [fieldOf("draft", OfferDraftDto)], ghost: [reader()] }),
    );
    expect(found.map((one) => one.nodes)).toEqual([["ghost"]]);
  });

  it("leaves a history field to its own rule", () => {
    const fields = new Map<ComponentName, readonly ResolvedField[]>([
      [name("reader"), [fieldOf("old", OfferSentDto, { history: {} })]],
    ]);
    const graph = graphOf(
      [nodeOf("start"), nodeOf("reader")],
      [edgeWith("start", "reader", [])],
      ["start"],
    );
    const outdated = scopeOf({ OfferSentDto: stateOf(SlotStatus.Outdated) });
    const flow = dataflowOf(graph, fields, { start: [scopeOf({})], reader: [outdated] });
    expect(outdatedRules({ ...contextOf(graph, {}, undefined, flow), fields })).toEqual([]);
  });
});

describe("[launch.branch-outdates-sibling]", () => {
  const launch = (branches: readonly string[]) => launchOf("launcher", branches);

  /** A launch whose branches' values and readers are the ones given; the plan is current at the launch. */
  function joined(
    branches: readonly string[],
    reads: Readonly<Record<string, readonly string[]>>,
    values: readonly ValueWrite[],
    groups: readonly JoinGroup[],
    start: readonly ValueWrite[] = [write(OfferDraftDto)],
  ): AnalysisContext {
    const one = launch(branches);
    const graph = graphOf(
      [nodeOf("start"), nodeOf("launcher"), nodeOf("next")],
      [edgeWith("start", "launcher", start), joinEdge("launcher", "next", one, values, groups)],
      ["start"],
    );
    const fields = Object.fromEntries(
      Object.entries(reads).map(([node, shapes]) => [
        node,
        shapes.map((shape) =>
          fieldOf(shape, { OfferDraftDto, OfferSentDto, ProfileDto, ShortlistDto }[shape] as never),
        ),
      ]),
    );
    return contextOf(graph, fields);
  }

  it("names the writer, the reader, the values and the launch — and both sides in `nodes`", () => {
    const context = joined(
      ["reader", "renewer"],
      { reader: ["OfferDraftDto"], renewer: [] },
      [write(OfferSentDto), write(OfferDraftDto)],
      [
        groupOf("OfferSentDto", ["reader"], OfferSentDto),
        groupOf("OfferDraftDto", ["renewer"], OfferDraftDto),
      ],
    );
    expect(branchOutdatingRules(context)).toEqual([
      {
        code: "launch.branch-outdates-sibling",
        message:
          "renewer returns OfferDraftDto, which reader of the same launch was built from: reader's OfferSentDto is outdated at the join of launcher → inParallel(reader, renewer)",
        nodes: ["renewer", "reader"],
      },
    ]);
  });

  it("joins several writers and several readers with commas", () => {
    const context = joined(
      ["r-a", "r-b", "w-a", "w-b"],
      { "r-a": ["OfferDraftDto"], "r-b": [], "w-a": [], "w-b": [] },
      [write(OfferSentDto), write(OfferDraftDto)],
      [
        groupOf("OfferSentDto", ["r-a", "r-b"], OfferSentDto),
        groupOf("OfferDraftDto", ["w-a", "w-b"], OfferDraftDto),
      ],
    );
    expect(branchOutdatingRules(context).map((found) => [found.message, found.nodes])).toEqual([
      [
        "w-a, w-b returns OfferDraftDto, which r-a, r-b of the same launch was built from: r-a, r-b's OfferSentDto is outdated at the join of launcher → inParallel(r-a, r-b, w-a, w-b)",
        ["w-a", "w-b", "r-a", "r-b"],
      ],
    ]);
  });

  it("takes two values that share a branch for one value's business", () => {
    const context = joined(
      ["x", "y"],
      { x: ["OfferDraftDto"], y: [] },
      [write(OfferSentDto), write(OfferDraftDto)],
      [
        groupOf("OfferSentDto", ["x", "y"], OfferSentDto),
        groupOf("OfferDraftDto", ["y"], OfferDraftDto),
      ],
    );
    expect(branchOutdatingRules(context)).toEqual([]);
  });

  it("leaves a branch that renews what it read itself", () => {
    const context = joined(
      ["worker"],
      { worker: ["OfferDraftDto"] },
      [write(OfferDraftDto)],
      [groupOf("OfferDraftDto", ["worker"], OfferDraftDto)],
    );
    expect(branchOutdatingRules(context)).toEqual([]);
  });

  it("leaves a renewal of what no other branch read", () => {
    const context = joined(
      ["reader", "renewer"],
      { reader: ["ProfileDto"], renewer: [] },
      [write(OfferSentDto), write(OfferDraftDto)],
      [
        groupOf("OfferSentDto", ["reader"], OfferSentDto),
        groupOf("OfferDraftDto", ["renewer"], OfferDraftDto),
      ],
      [write(OfferDraftDto), write(ProfileDto)],
    );
    expect(branchOutdatingRules(context)).toEqual([]);
  });

  it("leaves a value that was no value yet at the launch", () => {
    const context = joined(
      ["reader", "writer"],
      { reader: ["OfferDraftDto"], writer: [] },
      [write(OfferSentDto), write(ProfileDto)],
      [
        groupOf("OfferSentDto", ["reader"], OfferSentDto),
        groupOf("ProfileDto", ["writer"], ProfileDto),
      ],
    );
    expect(branchOutdatingRules(context)).toEqual([]);
  });

  it("leaves a value that was no current value at the launch, whatever the reader was built from", () => {
    const one = launch(["reader", "renewer"]);
    const values = [write(OfferSentDto), write(ProfileDto)];
    const groups = [
      groupOf("OfferSentDto", ["reader"], OfferSentDto),
      groupOf("ProfileDto", ["renewer"], ProfileDto),
    ];
    const graph = graphOf(
      [nodeOf("start"), nodeOf("launcher"), nodeOf("next")],
      [edgeWith("start", "launcher", []), joinEdge("launcher", "next", one, values, groups)],
      ["start"],
    );
    const fields = new Map<ComponentName, readonly ResolvedField[]>([
      [name("reader"), [fieldOf("draft", OfferDraftDto)]],
      [name("renewer"), []],
    ]);
    // the draft was built from a profile the scope no longer holds as current
    const scope = scopeOf({
      OfferDraftDto: stateOf(SlotStatus.Current, { builtFrom: [slot("ProfileDto")] }),
      ProfileDto: stateOf(SlotStatus.Outdated),
    });
    const flow = dataflowOf(graph, fields, { start: [scopeOf({})], launcher: [scope] });
    expect(branchOutdatingRules(contextOf(graph, {}, undefined, flow))).toEqual([]);
    const current = scopeOf({
      OfferDraftDto: stateOf(SlotStatus.Current, { builtFrom: [slot("ProfileDto")] }),
      ProfileDto: stateOf(SlotStatus.Current),
    });
    const renewed = dataflowOf(graph, fields, { start: [scopeOf({})], launcher: [current] });
    expect(branchOutdatingRules(contextOf(graph, {}, undefined, renewed))).toHaveLength(1);
  });

  it("follows what the values read were built from, however deep, and ends on a cycle", () => {
    const one = launch(["reader", "renewer"]);
    const values = [write(OfferSentDto), write(OfferDraftDto)];
    const groups = [
      groupOf("OfferSentDto", ["reader"], OfferSentDto),
      groupOf("OfferDraftDto", ["renewer"], OfferDraftDto),
    ];
    const graph = graphOf(
      [nodeOf("start"), nodeOf("launcher"), nodeOf("next")],
      [edgeWith("start", "launcher", []), joinEdge("launcher", "next", one, values, groups)],
      ["start"],
    );
    const fields = new Map<ComponentName, readonly ResolvedField[]>([
      [name("reader"), [fieldOf("profile", ProfileDto)]],
      [name("renewer"), []],
    ]);
    const current = (builtFrom: readonly string[]): SlotState =>
      stateOf(SlotStatus.Current, { builtFrom: builtFrom.map(slot) });
    const deep = scopeOf({
      ProfileDto: current(["ShortlistDto"]),
      ShortlistDto: current(["OfferSentDto", "ProfileDto"]),
      OfferSentDto: current(["OfferDraftDto", "ShortlistDto"]),
      OfferDraftDto: current(["ShortlistDto"]),
    });
    const flow = dataflowOf(graph, fields, { start: [scopeOf({})], launcher: [deep] });
    // the reader read the profile; the renewer writes the draft that profile was built from through the cycle
    expect(
      branchOutdatingRules(contextOf(graph, {}, undefined, flow)).map((one) => one.nodes),
    ).toEqual([["renewer", "reader"]]);
  });

  it("looks at join edges only, and at their joins", () => {
    const one = launch(["reader", "renewer"]);
    const values = [write(OfferSentDto), write(OfferDraftDto)];
    const groups = [
      groupOf("OfferSentDto", ["reader"], OfferSentDto),
      groupOf("OfferDraftDto", ["renewer"], OfferDraftDto),
    ];
    const bad = joinEdge("launcher", "next", one, values, groups);
    const strayJoin = {
      ...edgeWith("launcher", "next-b", []),
      join: (bad as { join: unknown }).join,
    };
    const noJoin = { ...bad, to: "next-c", join: undefined };
    const graph = graphOf(
      [nodeOf("start"), nodeOf("launcher")],
      [edgeWith("start", "launcher", [write(OfferDraftDto)]), strayJoin as never, noJoin as never],
      ["start"],
    );
    const fields = { reader: [fieldOf("draft", OfferDraftDto)], renewer: [] };
    expect(branchOutdatingRules(contextOf(graph, fields))).toEqual([]);
  });
});

describe("[flow.unused-output]", () => {
  const plain = (
    graph: FlowGraph,
    fields: Record<string, readonly ResolvedField[]> = {},
    launches: readonly FlowLaunch[] = [],
  ) => dataOutputRules(contextOf(graph, fields, { launches }));

  it("names the producer and the class of a value nobody reads, once each", () => {
    const graph = graphOf(
      [nodeOf("start"), nodeOf("maker"), nodeOf("end"), nodeOf("end-b")],
      [
        edgeWith("start", "maker", []),
        edgeWith("maker", "end", [write(OfferDraftDto), write(OfferSentDto)]),
        edgeWith("maker", "end-b", [write(OfferDraftDto), write(OfferSentDto)]),
      ],
      ["start"],
    );
    expect(plain(graph)).toEqual([
      {
        code: "flow.unused-output",
        message:
          "maker returns OfferDraftDto that no node reads — read it in a node below, or remove it",
        nodes: ["maker"],
      },
      {
        code: "flow.unused-output",
        message:
          "maker returns OfferSentDto that no node reads — read it in a node below, or remove it",
        nodes: ["maker"],
      },
    ]);
  });

  it("takes a value some producer of the join read as read, and names the join otherwise", () => {
    const one = launchOf("launcher", ["w-a", "w-b"]);
    const graph = graphOf(
      [nodeOf("start"), nodeOf("launcher"), nodeOf("next")],
      [
        edgeWith("start", "launcher", []),
        joinEdge(
          "launcher",
          "next",
          one,
          [write(OfferDraftDto), write(OfferSentDto)],
          [
            groupOf("OfferDraftDto", ["w-a", "w-b"], OfferDraftDto),
            groupOf("OfferSentDto", ["w-a", "w-b"], OfferSentDto),
          ],
        ),
      ],
      ["start"],
    );
    const read = (node: string, slotName: string): ResolvedField[] => [
      fieldOf("f", slotName === "OfferDraftDto" ? OfferDraftDto : OfferSentDto, { label: node }),
    ];
    const found = plain(graph, { next: read("next", "OfferDraftDto") });
    expect(found).toEqual([
      {
        code: "flow.unused-output",
        message:
          "the join of launcher → inParallel(w-a, w-b) returns OfferSentDto that no node reads — read it in a node below, or remove it",
        nodes: ["w-a", "w-b"],
      },
    ]);
  });

  it("counts a value one of several producers gave as read when that one was read", () => {
    const one = launchOf("launcher", ["w-a", "w-b"]);
    const graph = graphOf(
      [nodeOf("start"), nodeOf("launcher"), nodeOf("next")],
      [
        edgeWith("start", "launcher", []),
        joinEdge(
          "launcher",
          "next",
          one,
          [write(OfferDraftDto)],
          [groupOf("OfferDraftDto", ["w-a", "w-b"], OfferDraftDto)],
        ),
      ],
      ["start"],
    );
    // only `w-a`'s value is read (a state the data flow has with `w-a` alone as the producer)
    const fields = new Map<ComponentName, readonly ResolvedField[]>([
      [name("next"), [fieldOf("draft", OfferDraftDto)]],
    ]);
    const flow = dataflowOf(graph, fields, {
      start: [scopeOf({})],
      launcher: [scopeOf({})],
      next: [scopeOf({ OfferDraftDto: stateOf(SlotStatus.Current, { producers: [name("w-a")] }) })],
    });
    expect(dataOutputRules({ ...contextOf(graph, {}, { launches: [one] }, flow), fields })).toEqual(
      [],
    );
  });

  it("reads the list of a per-item launch as read by its launcher", () => {
    const list = listOf(OfferDraftDto);
    const one = asFixture<FlowLaunch>({
      ...launchOf("lister", ["w-a"]),
      items: list,
      form: "for-each-item",
    });
    const graph = graphOf(
      [nodeOf("start"), nodeOf("lister"), nodeOf("end")],
      [edgeWith("start", "lister", []), edgeWith("lister", "end", [write(list)])],
      ["start"],
    );
    expect(plain(graph, {}, [one])).toEqual([]);
    expect(plain(graph, {}, [])).toHaveLength(1);
  });

  it("leaves a branch's case value, and values after a launch that hold one", () => {
    const graph = graphOf(
      [nodeOf("start"), nodeOf("maker"), nodeOf("end")],
      [edgeWith("start", "maker", []), edgeWith("maker", "end", [write(OfferDraftDto, true)])],
      ["start"],
    );
    expect(plain(graph)).toEqual([]);
    const joinCase = graphOf(
      [nodeOf("start"), nodeOf("launcher"), nodeOf("end")],
      [
        edgeWith("start", "launcher", []),
        {
          ...joinEdge(
            "launcher",
            "end",
            launchOf("launcher", ["w"]),
            [],
            [],
            [write(OfferDraftDto, true)],
          ),
        },
      ],
      ["start"],
    );
    expect(plain(joinCase)).toEqual([]);
  });

  it("counts the slices of a polymorphic list as read through them or through the list", () => {
    const list = listOf(OfferDraftDto, OfferSentDto);
    const written = withSlices([write(list)]);
    const graph = (): FlowGraph =>
      graphOf(
        [nodeOf("start"), nodeOf("maker"), nodeOf("end")],
        [edgeWith("start", "maker", []), edgeWith("maker", "end", written)],
        ["start"],
      );
    // nothing reads: each class is reported once, through its slice — the list itself is one value with them
    expect(plain(graph()).map((found) => found.message)).toEqual([
      "maker returns listOf(OfferDraftDto) that no node reads — read it in a node below, or remove it",
      "maker returns listOf(OfferSentDto) that no node reads — read it in a node below, or remove it",
    ]);
    // one class read through its slice: the other still reported
    expect(
      plain(graph(), { end: [fieldOf("drafts", listOf(OfferDraftDto))] }).map(
        (found) => found.message,
      ),
    ).toEqual([
      "maker returns listOf(OfferSentDto) that no node reads — read it in a node below, or remove it",
    ]);
    // the whole list read: every class is read
    expect(plain(graph(), { end: [fieldOf("all", list)] })).toEqual([]);
  });

  it("is silent past the limit of scopes, where the reads are incomplete", () => {
    const graph = graphOf(
      [nodeOf("start"), nodeOf("maker"), nodeOf("end")],
      [edgeWith("start", "maker", []), edgeWith("maker", "end", [write(OfferDraftDto)])],
      ["start"],
    );
    const real = runDataflow(graph, new Map());
    const big = withTooLarge(real, "end");
    expect(dataOutputRules(contextOf(graph, {}, { launches: [] }, big))).toEqual([]);
    expect(dataOutputRules(contextOf(graph, {}, { launches: [] }))).toHaveLength(1);
  });
});

describe("the hint of a quorum that may leave the producer out", () => {
  const field = fieldOf("score", OfferDraftDto);
  const quorum = { kind: "count", min: 2 } as never;
  const quorumJoin = (
    from: string,
    to: string,
    groups: readonly JoinGroup[],
    more: Partial<FlowEdge> = {},
  ): FlowEdge => ({
    ...joinEdge(from, to, launchOf(from, ["a", "b"]), [], groups),
    ...more,
    join: { launch: launchOf(from, ["a", "b"]), values: [], groups, quorum },
  });
  const optionalGroup = groupOf("OfferDraftDto", ["agent-b", "agent-a"], optional(OfferDraftDto));
  const hint = (edges: readonly FlowEdge[], path: readonly string[]): string =>
    leftOutHint(graphOf([], edges, []), field, "OfferDraftDto", path.map(name));

  it("names who may be left out and the fix", () => {
    expect(
      hint([quorumJoin("launcher", "reader", [optionalGroup])], ["start", "launcher", "reader"]),
    ).toBe(
      " (agent-b, agent-a may be left out of the quorum) — make it optional(OfferDraftDto) or listOf(OfferDraftDto)",
    );
  });

  it("is empty when the edge is not on the path, or the path leaves it elsewhere", () => {
    const edges = [quorumJoin("launcher", "reader", [optionalGroup])];
    expect(hint(edges, ["start", "reader"])).toBe("");
    expect(hint(edges, ["start", "launcher", "elsewhere"])).toBe("");
    expect(hint(edges, ["start", "launcher"])).toBe("");
    expect(hint(edges, ["reader", "launcher", "elsewhere"])).toBe("");
    // the edge's own end first in a path that never goes through its start
    expect(hint(edges, ["reader", "elsewhere"])).toBe("");
  });

  it("is empty for an edge that is no quorum join", () => {
    const path = ["start", "launcher", "reader"];
    const plainJoin = quorumJoin("launcher", "reader", [optionalGroup]);
    expect(
      hint([{ ...plainJoin, join: { ...plainJoin.join, quorum: undefined } } as never], path),
    ).toBe("");
    expect(hint([{ ...plainJoin, kind: EdgeKind.Next }], path)).toBe("");
    expect(hint([{ ...plainJoin, join: undefined }], path)).toBe("");
  });

  it("looks only at a group of the field's slot that is an optional single answer", () => {
    const path = ["start", "launcher", "reader"];
    const [other] = [groupOf("OfferSentDto", ["x"], optional(OfferSentDto))];
    const required = groupOf("OfferDraftDto", ["x"], OfferDraftDto);
    const problem = { ...groupOf("OfferDraftDto", ["x"], undefined) };
    const several = groupOf("OfferDraftDto", ["x"], listOf(OfferDraftDto), true);
    for (const groups of [[other], [required], [problem], [several]] as const)
      expect(hint([quorumJoin("launcher", "reader", [...groups])], path)).toBe("");
    // an earlier group that does not carry it does not hide a later one that does
    expect(
      hint([quorumJoin("launcher", "reader", [required, problem, several, optionalGroup])], path),
    ).toContain("agent-b, agent-a may be left out");
    // and an edge without one does not hide a later edge
    expect(
      hint(
        [
          quorumJoin("launcher", "reader", [required]),
          quorumJoin("launcher", "reader", [optionalGroup]),
        ],
        path,
      ),
    ).toContain("may be left out");
  });
});
