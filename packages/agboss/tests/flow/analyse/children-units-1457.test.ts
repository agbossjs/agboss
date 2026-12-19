import { describe, expect, it } from "vitest";
import { Text } from "../../../src/dto/index.js";
import { listOf, optional } from "../../../src/flow/dto-wrappers.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import {
  childEntriesOf,
  childFieldsOf,
  chooseStarts,
  StartChoice,
} from "../../../src/flow/analyse/children.js";
import { EdgeKind, valueWrite, type FlowEdge } from "../../../src/flow/analyse/flow-graph.js";
import {
  slotOfDto,
  slotOfField,
  slotOfValue,
  SlotStatus,
  type AbstractScope,
  type SlotKey,
  type SlotState,
} from "../../../src/flow/analyse/scope.js";
import { Ttl } from "../../../src/index.js";
import { StepKind } from "../../../src/flow/ast.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { days } from "../../../src/units/index.js";

/**
 * #1457 (shard `flow-launch`): where a parent enters its children — the value an edge brings, the starts it fits, the fields
 * a child's start reads and the start chosen on the scopes that reach the edge — on graphs written as the data they are.
 */

class ADto {
  @Text({ prompt: "a" })
  a!: string;
}
class BDto {
  @Text({ prompt: "b" })
  b!: string;
}
class CDto {
  @Text({ prompt: "c" })
  c!: string;
}

@WorkflowStart({ name: "units-a-workflow-start", description: "A", input: ADto })
class StartA {}
@WorkflowStart({ name: "units-b-workflow-start", description: "B", input: { b: BDto, c: CDto } })
class StartB {}
@WorkflowStart({
  name: "units-c-workflow-start",
  description: "C",
  input: { b: BDto, c: listOf(CDto) },
})
class StartC {}
@WorkflowStart({ name: "units-x-workflow-start", description: "X", input: { b: BDto, a: ADto } })
class StartX {}
@WorkflowStart({
  name: "units-y-workflow-start",
  description: "Y",
  input: { b: BDto, o: optional(CDto) },
})
class StartY {}
@WorkflowStart({
  name: "units-z-workflow-start",
  description: "Z",
  input: { b: BDto, a: ADto, c: CDto },
})
class StartZ {}
@WorkflowFinish({ name: "units-a-workflow-finish", description: "A", output: ADto })
class FinishA {}

let count = 0;
const workflowOf = (...starts: readonly (abstract new () => unknown)[]) => {
  count += 1;
  @Workflow({
    name: `units-${String(count)}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: starts.map((start) => ({
      source: { kind: ComponentKind.WorkflowStart, node: start },
      steps: [{ kind: StepKind.To, target: FinishA, targetKind: ComponentKind.WorkflowFinish }],
    })) as never,
  })
  class UnitsWorkflow {}
  return UnitsWorkflow;
};

const named = (text: string): ComponentName => text as never;
const workflowNode = (
  name: string,
  workflow: abstract new () => unknown,
  kind = ComponentKind.Workflow,
) =>
  ({ name: named(name), kind, component: workflow, declaration: { kind, options: {} } }) as never;
const graphOf = (nodes: readonly unknown[], edges: readonly FlowEdge[]) =>
  ({
    nodes: new Map((nodes as { name: ComponentName }[]).map((node) => [node.name, node])),
    edges,
    starts: [],
  }) as never;
const edgeOf = (kind: EdgeKind, more: object = {}): FlowEdge => ({
  from: named("from-agent"),
  to: named("child-workflow"),
  kind,
  writes: [],
  ...more,
});

const OneStart = workflowOf(StartA);
const TwoStarts = workflowOf(StartA, StartB);
const ThreeStarts = workflowOf(StartA, StartB, StartC);
const NoStarts = workflowOf();

describe("#1457 the edges into a child workflow", () => {
  const entriesOf = (workflow: abstract new () => unknown, edge: FlowEdge) =>
    childEntriesOf(graphOf([workflowNode("child-workflow", workflow)], [edge]));

  it("one entry per edge into a workflow; none for an edge into anything else, or into a node the graph lacks", () => {
    const graph = graphOf(
      [
        workflowNode("child-workflow", OneStart),
        workflowNode("other-agent", OneStart, ComponentKind.Agent),
      ],
      [
        edgeOf(EdgeKind.Next),
        edgeOf(EdgeKind.Next, { to: named("other-agent") }),
        edgeOf(EdgeKind.Next, { to: named("ghost-workflow") }),
      ],
    );

    expect(childEntriesOf(graph).map((one) => one.edge.to)).toEqual(["child-workflow"]);
  });

  it("a node that is a workflow in kind only has no child", () => {
    class NotDeclared {
      readonly marker = "plain";
    }

    expect(
      childEntriesOf(
        graphOf([workflowNode("child-workflow", NotDeclared)], [edgeOf(EdgeKind.Next)]),
      ),
    ).toEqual([]);
  });

  it("the value a step brings is its last write; a join's is its join's last value, not the edge's own", () => {
    const writes = [valueWrite(ADto, false), valueWrite(BDto, false)];
    const next = entriesOf(TwoStarts, edgeOf(EdgeKind.Next, { writes }))[0];
    const joined = entriesOf(
      TwoStarts,
      edgeOf(EdgeKind.Join, {
        writes,
        join: {
          values: [valueWrite(CDto, false), valueWrite(ADto, false)],
          groups: [],
          launch: {},
        },
      }),
    )[0];
    const joinWithout = entriesOf(TwoStarts, edgeOf(EdgeKind.Join, { writes }))[0];
    const empty = entriesOf(TwoStarts, edgeOf(EdgeKind.Next))[0];
    const wrapped = entriesOf(
      TwoStarts,
      edgeOf(EdgeKind.Next, { writes: [valueWrite(listOf(ADto), false)] }),
    )[0];

    expect(next?.value).toBe(BDto);
    expect(joined?.value).toBe(ADto);
    expect(joinWithout).not.toHaveProperty("value");
    expect(empty).not.toHaveProperty("value");
    expect(wrapped?.value).toEqual(listOf(ADto));
  });

  it("a per-item launch brings its item; a launch that is no per-item run brings what the step wrote", () => {
    const launch = (items: unknown) => ({
      items,
      branches: [],
      listed: [],
      launcher: named("from-agent"),
    });
    const item = entriesOf(
      TwoStarts,
      edgeOf(EdgeKind.Launch, {
        launch: launch({ element: ADto }),
        writes: [valueWrite(BDto, false)],
      }),
    )[0];
    const several = entriesOf(
      TwoStarts,
      edgeOf(EdgeKind.Launch, {
        launch: launch(listOf(ADto, BDto)),
        writes: [valueWrite(BDto, false)],
      }),
    )[0];
    const wide = entriesOf(
      TwoStarts,
      edgeOf(EdgeKind.Launch, { launch: launch(undefined), writes: [valueWrite(BDto, false)] }),
    )[0];
    const noLaunch = entriesOf(
      TwoStarts,
      edgeOf(EdgeKind.Launch, { writes: [valueWrite(BDto, false)] }),
    )[0];
    const next = entriesOf(
      TwoStarts,
      edgeOf(EdgeKind.Next, {
        launch: launch({ element: ADto }),
        writes: [valueWrite(BDto, false)],
      }),
    )[0];

    expect([item?.value, item?.isPerItem]).toEqual([ADto, true]);
    expect(several?.isPerItem).toBe(true);
    expect(several).not.toHaveProperty("value");
    expect([wide?.isPerItem, noLaunch?.isPerItem, next?.isPerItem]).toEqual([false, false, false]);
    expect(wide).not.toHaveProperty("value");
    expect(noLaunch).not.toHaveProperty("value");
    expect(next?.value).toBe(BDto);
  });

  it("the starts a value fits: the only start always; of several, the ones with a required field of its type", () => {
    const into = (
      workflow: abstract new () => unknown,
      writes: readonly ReturnType<typeof valueWrite>[],
    ) =>
      entriesOf(workflow, edgeOf(EdgeKind.Next, { writes }))[0]?.candidates.map(
        (start) => start.name,
      );

    expect(into(OneStart, [valueWrite(CDto, false)])).toEqual(["units-a-workflow-start"]);
    expect(into(OneStart, [])).toEqual(["units-a-workflow-start"]);
    expect(into(TwoStarts, [valueWrite(ADto, false)])).toEqual(["units-a-workflow-start"]);
    expect(into(TwoStarts, [valueWrite(BDto, false)])).toEqual(["units-b-workflow-start"]);
    expect(into(ThreeStarts, [valueWrite(BDto, false)])).toEqual([
      "units-b-workflow-start",
      "units-c-workflow-start",
    ]);
    expect(into(TwoStarts, [valueWrite(listOf(CDto), false)])).toEqual([]);
    expect(into(TwoStarts, [])).toEqual([]);
    expect(into(NoStarts, [valueWrite(ADto, false)])).toEqual([]);
    expect(into(NoStarts, [])).toEqual([]);
    // a start's optional field is no way in
    expect(into(ThreeStarts, [valueWrite(listOf(CDto), false)])).toEqual([
      "units-c-workflow-start",
    ]);
  });

  it("the entry as a whole", () => {
    const edge = edgeOf(EdgeKind.Next, { writes: [valueWrite(ADto, false)] });
    const [found] = entriesOf(OneStart, edge);

    expect(found).toStrictEqual({
      edge,
      child: found?.child,
      value: ADto,
      isPerItem: false,
      candidates: found?.child.starts,
    });
    expect(found?.child.name).toBe("units-1-workflow");
  });
});

describe("#1457 what a child node reads of the parent's scope", () => {
  const entries = childEntriesOf(
    graphOf(
      [workflowNode("child-workflow", ThreeStarts), workflowNode("other-workflow", OneStart)],
      [
        edgeOf(EdgeKind.Next, { writes: [valueWrite(BDto, false)] }),
        edgeOf(EdgeKind.Next, { to: named("other-workflow"), writes: [valueWrite(ADto, false)] }),
      ],
    ),
  );

  it("every field of every start the edges may enter through, named by start, never required", () => {
    expect(childFieldsOf(entries, named("child-workflow"))).toEqual([
      {
        name: "units-b-workflow-start.b",
        label: "child-workflow (units-b-workflow-start.b: BDto)",
        shape: BDto,
        slot: slotOfDto(BDto),
        isRequired: false,
        isList: false,
        isPassThrough: false,
      },
      {
        name: "units-b-workflow-start.c",
        label: "child-workflow (units-b-workflow-start.c: CDto)",
        shape: CDto,
        slot: slotOfDto(CDto),
        isRequired: false,
        isList: false,
        isPassThrough: false,
      },
      {
        name: "units-c-workflow-start.b",
        label: "child-workflow (units-c-workflow-start.b: BDto)",
        shape: BDto,
        slot: slotOfDto(BDto),
        isRequired: false,
        isList: false,
        isPassThrough: false,
      },
      {
        name: "units-c-workflow-start.c",
        label: "child-workflow (units-c-workflow-start.c: listOf(CDto))",
        shape: listOf(CDto),
        slot: slotOfField(listOf(CDto)).slot,
        isRequired: false,
        isList: true,
        isPassThrough: false,
      },
    ]);
  });

  it("a start that takes one whole input is named as the start; another node's entries are not its own", () => {
    expect(
      childFieldsOf(entries, named("other-workflow")).map((field) => [field.name, field.label]),
    ).toEqual([["units-a-workflow-start", "other-workflow (units-a-workflow-start: ADto)"]]);
    expect(childFieldsOf(entries, named("nobody-workflow"))).toEqual([]);
  });
});

describe("#1457 the start an edge enters through", () => {
  const current = (): SlotState => ({
    status: SlotStatus.Current,
    producers: [],
    builtFrom: [],
    count: 1,
  });
  const scopeOf = (...slots: readonly SlotKey[]): AbstractScope =>
    new Map(slots.map((slot) => [slot, current()]));
  const dataflowOf = (...scopes: readonly AbstractScope[]) =>
    ({
      scopes: new Map([
        [
          named("from-agent"),
          {
            states: new Map(
              scopes.map((scope, index) => [
                `s${String(index)}`,
                { scope, key: `s${String(index)}`, depth: 0 },
              ]),
            ),
          },
        ],
      ]),
      provenance: { fields: new Map(), readsEverything: new Set() },
    }) as never;
  const choose = (
    workflow: abstract new () => unknown,
    writes: readonly ReturnType<typeof valueWrite>[],
    ...scopes: readonly AbstractScope[]
  ) => {
    const entry = childEntriesOf(
      graphOf([workflowNode("child-workflow", workflow)], [edgeOf(EdgeKind.Next, { writes })]),
    );
    return chooseStarts(entry, dataflowOf(...scopes))[0];
  };
  const names = (starts: readonly { name: string }[] | undefined) =>
    starts?.map((start) => start.name);

  it("no start takes it", () => {
    const found = choose(TwoStarts, [valueWrite(listOf(CDto), false)], scopeOf());

    expect([found?.choice, found?.starts]).toEqual([StartChoice.NoMatch, []]);
  });

  it("one does: the only start of a child, or the only one that fits the value", () => {
    expect(names(choose(OneStart, [], scopeOf())?.starts)).toEqual(["units-a-workflow-start"]);
    expect(choose(OneStart, [], scopeOf())?.choice).toBe(StartChoice.Chosen);
    const fits = choose(TwoStarts, [valueWrite(BDto, false)], scopeOf());
    expect([fits?.choice, names(fits?.starts)]).toEqual([
      StartChoice.Chosen,
      ["units-b-workflow-start"],
    ]);
  });

  it("several do: the one whose other required fields are on every arriving path, else the choice is ambiguous", () => {
    // b-start and c-start both take BDto; each also needs a CDto field: b-start's is current, c-start's list is not
    const both = scopeOf(slotOfDto(BDto), slotOfDto(CDto));
    const only = choose(ThreeStarts, [valueWrite(BDto, false)], both);
    expect([only?.choice, names(only?.starts)]).toEqual([
      StartChoice.Chosen,
      ["units-b-workflow-start"],
    ]);

    // a path that lacks the CDto: none fits, the choice is between the candidates
    const lacking = choose(ThreeStarts, [valueWrite(BDto, false)], scopeOf(slotOfDto(BDto)), both);
    expect([lacking?.choice, names(lacking?.starts)]).toEqual([
      StartChoice.Ambiguous,
      ["units-b-workflow-start", "units-c-workflow-start"],
    ]);

    // both fit: both are told
    const everything = scopeOf(slotOfDto(BDto), slotOfDto(CDto), slotOfValue(listOf(CDto)));
    const tie = choose(ThreeStarts, [valueWrite(BDto, false)], everything);
    expect([tie?.choice, names(tie?.starts)]).toEqual([
      StartChoice.Ambiguous,
      ["units-b-workflow-start", "units-c-workflow-start"],
    ]);
    expect(tie?.arriving).toHaveLength(1);
  });

  it("two fit of three candidates: the two, not all three", () => {
    @WorkflowStart({
      name: "units-d-workflow-start",
      description: "D",
      input: { b: BDto, a: ADto },
    })
    class StartD {}
    const four = workflowOf(StartB, StartC, StartD);
    // b-start needs c, c-start needs the list, d-start needs a: only b's and d's others are there
    const scope = scopeOf(slotOfDto(BDto), slotOfDto(CDto), slotOfDto(ADto));
    const found = choose(four, [valueWrite(BDto, false)], scope);

    expect([found?.choice, names(found?.starts)]).toEqual([
      StartChoice.Ambiguous,
      ["units-b-workflow-start", "units-d-workflow-start"],
    ]);
  });

  it("the other fields are the required ones the value does not fill: an optional one, and the value's own, are not asked", () => {
    const three = workflowOf(StartX, StartY, StartZ);
    // only `a` is on the path: x needs a, y needs nothing else (its other field is optional), z needs a and c
    const found = choose(three, [valueWrite(BDto, false)], scopeOf(slotOfDto(ADto)));

    expect([found?.choice, names(found?.starts)]).toEqual([
      StartChoice.Ambiguous,
      ["units-x-workflow-start", "units-y-workflow-start"],
    ]);
    // nothing is on the path: y alone needs nothing
    const none = choose(three, [valueWrite(BDto, false)], scopeOf());
    expect([none?.choice, names(none?.starts)]).toEqual([
      StartChoice.Chosen,
      ["units-y-workflow-start"],
    ]);
    // no start fits: the choice is between every candidate
    const nobody = choose(workflowOf(StartX, StartZ), [valueWrite(BDto, false)], scopeOf());
    expect([nobody?.choice, names(nobody?.starts)]).toEqual([
      StartChoice.Ambiguous,
      ["units-x-workflow-start", "units-z-workflow-start"],
    ]);
    // `a` and `c` on the path: all three fit
    const all = choose(three, [valueWrite(BDto, false)], scopeOf(slotOfDto(ADto), slotOfDto(CDto)));
    expect(names(all?.starts)).toEqual([
      "units-x-workflow-start",
      "units-y-workflow-start",
      "units-z-workflow-start",
    ]);
    // one path lacks `a`: x and z fail on it
    const lacking = choose(
      three,
      [valueWrite(BDto, false)],
      scopeOf(slotOfDto(ADto), slotOfDto(CDto)),
      scopeOf(slotOfDto(CDto)),
    );
    expect([lacking?.choice, names(lacking?.starts)]).toEqual([
      StartChoice.Chosen,
      ["units-y-workflow-start"],
    ]);
  });

  it("the field the value fills is not asked of the path: the edge brings it", () => {
    const edge = edgeOf(EdgeKind.Next);
    const three = workflowOf(StartX, StartY, StartZ);
    const [entry] = childEntriesOf(graphOf([workflowNode("child-workflow", three)], [edge]));
    // the edge writes nothing here, so the value is in no arriving scope
    const forced = { ...entry, value: BDto, candidates: entry?.child.starts } as never;

    const found = chooseStarts([forced], dataflowOf(scopeOf(slotOfDto(ADto))))[0];

    expect([found?.choice, names(found?.starts)]).toEqual([
      StartChoice.Ambiguous,
      ["units-x-workflow-start", "units-y-workflow-start"],
    ]);
  });

  it("with no value to choose by, the starts are told apart by their fields alone", () => {
    const edge = edgeOf(EdgeKind.Next);
    const [entry] = childEntriesOf(graphOf([workflowNode("child-workflow", TwoStarts)], [edge]));
    const forced = { ...entry, candidates: entry?.child.starts } as never;

    const found = chooseStarts(
      [forced],
      dataflowOf(scopeOf(slotOfDto(BDto), slotOfDto(CDto), slotOfDto(ADto))),
    )[0];

    expect(found?.choice).toBe(StartChoice.Ambiguous);
    expect(names(found?.starts)).toEqual(["units-a-workflow-start", "units-b-workflow-start"]);
  });

  it("every arriving scope of the edge's origin, once for each", () => {
    const found = choose(OneStart, [valueWrite(ADto, false)], scopeOf(), scopeOf(slotOfDto(ADto)));

    expect(found?.arriving).toHaveLength(2);
  });
});
