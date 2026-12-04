import { describe, expect, it } from "vitest";
import { Text } from "../../../src/dto/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { listOf, oneOf, optional, type ValueShape } from "../../../src/flow/dto-wrappers.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import {
  EdgeKind,
  valueWrite,
  type FlowEdge,
  type FlowLaunch,
  type FlowNode,
} from "../../../src/flow/analyse/flow-graph.js";
import type { JoinGroup, NodeLookup } from "../../../src/flow/analyse/join-groups.js";
import { branchReads, joinValueWrites, stepOf } from "../../../src/flow/analyse/launches.js";
import type { Provenance } from "../../../src/flow/analyse/outdating.js";
import {
  slotOfDto,
  slotOfValue,
  SlotStatus,
  writtenValue,
  type AbstractScope,
  type SlotKey,
  type SlotState,
} from "../../../src/flow/analyse/scope.js";
import {
  countQuorumGroupsOf,
  groupQuorumGroupsOf,
  groupTargetNames,
  isWholeQuorum,
} from "../../../src/flow/analyse/quorum-joins.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { inline } from "../../../src/index.js";

/**
 * #1457 (shard `flow-launch`): what a launch's join writes into the scope and what a quorum's join gives, on scopes, edges
 * and launches written as the data they are.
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
class DDto {
  @Text({ prompt: "d" })
  d!: string;
}
class EDto {
  @Text({ prompt: "e" })
  e!: string;
}
class WDto {
  @Text({ prompt: "w" })
  w!: string;
}
class ZDto {
  @Text({ prompt: "z" })
  z!: string;
}
// a class label that sorts after the one of a list
class zebraDto {
  @Text({ prompt: "zebra" })
  zebra!: string;
}

const named = (text: string): ComponentName => text as never;
const bySlot = (first: readonly unknown[], second: readonly unknown[]): number =>
  (first[0] as string).localeCompare(second[0] as string);
const slotOf = slotOfDto;

const current = (
  producers: readonly string[],
  builtFrom: readonly SlotKey[] = [],
  count = 1,
): SlotState => ({
  status: SlotStatus.Current,
  producers: producers.map(named),
  builtFrom,
  count,
});

const scopeOf = (entries: readonly (readonly [SlotKey, SlotState])[]): AbstractScope =>
  new Map(entries);

const provenanceOf = (
  reads: Readonly<Record<string, readonly (abstract new () => unknown)[]>>,
): Provenance =>
  ({
    fields: new Map(
      Object.entries(reads).map(([node, classes]) => [
        named(node),
        classes.map((dto) => ({ slot: slotOf(dto as never) })),
      ]),
    ),
    readsEverything: new Set(),
  }) as never;

const launchOf = (more: Partial<FlowLaunch> = {}): FlowLaunch => ({
  launcher: named("launcher-agent"),
  call: "inParallel",
  form: "in-parallel",
  branches: [],
  listed: [],
  isRouterLaunch: false,
  ...more,
});

const branch = (node: string, copies = 1, isOptional = false) =>
  ({
    node: named(node),
    copies,
    kind: ComponentKind.Agent,
    skip: [],
    isOptional,
    alwaysRuns: true,
  }) as never;

describe("#1457 what a branch read at its launch", () => {
  const scope = scopeOf([
    [slotOf(ADto), current(["start"])],
    [slotOf(BDto), current(["start"])],
    [slotOf(zebraDto), current(["start"])],
    [slotOf(CDto), { ...current(["start"]), status: SlotStatus.Outdated }],
  ]);
  const provenance = provenanceOf({
    "reader-agent": [zebraDto, BDto, CDto, ADto, DDto],
  });

  it("its current fields, sorted and once", () => {
    expect(branchReads(scope, launchOf(), named("reader-agent"), provenance)).toEqual([
      slotOf(ADto),
      slotOf(BDto),
      slotOf(zebraDto),
    ]);
  });

  it("a per-item run read its list, not the item: the list's slot stands in the item's place, sorted in", () => {
    const items = listOf(ADto);

    const read = branchReads(scope, launchOf({ items }), named("reader-agent"), provenance);

    expect(read).toEqual([slotOf(BDto), slotOfValue(items), slotOf(zebraDto)]);
    expect(read).not.toContain(slotOf(ADto));
  });

  it("the list is read even where the item was not", () => {
    const items = listOf(DDto);

    expect(branchReads(scope, launchOf({ items }), named("reader-agent"), provenance)).toEqual([
      slotOf(ADto),
      slotOf(BDto),
      slotOfValue(items),
      slotOf(zebraDto),
    ]);
  });

  it("a list of several classes is no one item's list: the read stays as it was", () => {
    expect(
      branchReads(
        scope,
        launchOf({ items: listOf(ADto, BDto) }),
        named("reader-agent"),
        provenance,
      ),
    ).toEqual([slotOf(ADto), slotOf(BDto), slotOf(zebraDto)]);
  });
});

describe("#1457 what a join writes", () => {
  const plan = slotOf(CDto);
  const group = (
    producers: readonly string[],
    shape: ValueShape,
    isSeveral = false,
  ): JoinGroup => ({
    slot: slotOfValue(writtenValue(shape).value),
    producers: producers.map(named),
    isSeveral,
    shape,
  });
  const aGroup = group(["a-agent"], ADto);
  const bGroup = group(["b-agent"], BDto);

  const joinEdge = (
    groups: readonly JoinGroup[],
    writes = [] as ReturnType<typeof valueWrite>[],
  ): FlowEdge => {
    const launch = launchOf({
      branches: [branch("a-agent"), branch("b-agent")],
      listed: [named("a-agent"), named("b-agent")],
    });
    return {
      from: named("launcher-agent"),
      to: named("next-agent"),
      kind: EdgeKind.Join,
      writes,
      join: {
        launch,
        groups,
        values: groups.flatMap((one) =>
          one.shape === undefined ? [] : [valueWrite(one.shape, false)],
        ),
      },
    };
  };

  const provenance = provenanceOf({
    "a-agent": [CDto, ZDto],
    "b-agent": [ZDto, DDto],
    "launcher-agent": [],
  });

  it("every value of the join: its branches, what they read, one write for each group of producers", () => {
    const before = scopeOf([
      [plan, current(["start"])],
      [slotOf(ZDto), current(["start"])],
      [slotOf(DDto), current(["start"])],
    ]);

    const [only, ...more] = stepOf(joinEdge([aGroup, bGroup]), before, provenance);

    expect(more).toEqual([]);
    expect(only?.scope.get(slotOf(ADto))).toEqual(
      current(["a-agent"], [plan, slotOf(ZDto)].sort()),
    );
    expect(only?.scope.get(slotOf(BDto))).toEqual(
      current(["b-agent"], [slotOf(DDto), slotOf(ZDto)].sort()),
    );
    expect(only?.scope.get(plan)).toEqual(current(["start"]));
  });

  it("a branch that reads what the other gives is not told apart: producers are keyed by their whole list", () => {
    const together = group(["a-agent", "b-agent"], ADto);
    const alone = group(["a-agent"], BDto);
    const before = scopeOf([[plan, current(["start"])]]);

    const [only] = stepOf(joinEdge([together, alone]), before, provenance);

    expect(only?.scope.get(slotOf(ADto))?.producers).toEqual(["a-agent", "b-agent"]);
    expect(only?.scope.get(slotOf(BDto))?.producers).toEqual(["a-agent"]);
  });

  it("two values of one group of producers are written together", () => {
    const first = group(["a-agent"], ADto);
    const second = group(["a-agent"], BDto);
    const before = scopeOf([[plan, current(["start"])]]);

    const [only, ...more] = stepOf(joinEdge([first, second]), before, provenance);

    expect(more).toEqual([]);
    expect(only?.scope.get(slotOf(ADto))?.builtFrom).toEqual([plan]);
    expect(only?.scope.get(slotOf(BDto))?.builtFrom).toEqual([plan]);
  });

  it("one outdating cascade for all the values: what an earlier group renewed outdates what was built from it", () => {
    const before = scopeOf([
      [slotOf(ADto), current(["start"])],
      [slotOf(WDto), current(["w-agent"], [slotOf(ADto)])],
      [slotOf(ZDto), current(["start"])],
    ]);

    const [only] = stepOf(joinEdge([aGroup, bGroup]), before, provenance);

    expect(only?.scope.get(slotOf(WDto))?.status).toBe(SlotStatus.Outdated);
    expect([...(only?.causes ?? [])]).toEqual([[slotOf(WDto), slotOf(ADto)]]);
    expect([...(only?.replaced ?? [])]).toEqual([slotOf(ADto)]);
  });

  it("the launching step's own writes and what they outdated are kept beside the join's", () => {
    const before = scopeOf([
      [plan, current(["start"])],
      [slotOf(DDto), current(["d-agent"], [plan])],
      [slotOf(ADto), current(["start"])],
      [slotOf(WDto), current(["w-agent"], [slotOf(ADto)])],
    ]);

    const [only] = stepOf(joinEdge([aGroup], [valueWrite(CDto, false)]), before, provenance);

    expect(only?.scope.get(slotOf(DDto))?.status).toBe(SlotStatus.Outdated);
    expect(only?.scope.get(slotOf(WDto))?.status).toBe(SlotStatus.Outdated);
    expect(new Map(only?.causes)).toEqual(
      new Map([
        [slotOf(DDto), plan],
        [slotOf(WDto), slotOf(ADto)],
      ]),
    );
    expect(new Set(only?.replaced)).toEqual(new Set([plan, slotOf(ADto)]));
  });

  it("a list of several values counts them; a single value does not; a group no value can carry writes nothing", () => {
    const several = group(["a-agent"], listOf(EDto), true);
    const single = group(["b-agent"], BDto);
    const carriesNone: JoinGroup = {
      slot: "join:oneOf(CDto, DDto)" as SlotKey,
      producers: [named("a-agent")],
      isSeveral: true,
      problem: "no",
    };
    const before = scopeOf([[plan, current(["start"])]]);

    const [only] = stepOf(joinEdge([several, single, carriesNone]), before, provenance);

    expect(only?.scope.get(slotOfValue(listOf(EDto)))?.count).toBe(2);
    expect(only?.scope.get(slotOf(BDto))?.count).toBe(1);
    expect(only?.scope.has("join:oneOf(CDto, DDto)" as SlotKey)).toBe(false);
  });

  it("an optional value is written both ways: one scope with it, one without", () => {
    const maybe = group(["a-agent"], optional(ADto));
    const before = scopeOf([[plan, current(["start"])]]);

    const steps = stepOf(joinEdge([maybe]), before, provenance);

    expect(steps.map((step) => step.scope.has(slotOf(ADto)))).toEqual([false, true]);
  });

  it("only a join edge with its join writes the join's values", () => {
    const before = scopeOf([[plan, current(["start"])]]);
    const joined = joinEdge([aGroup]);

    expect(
      stepOf({ ...joined, kind: EdgeKind.Next }, before, provenance)[0]?.scope.has(slotOf(ADto)),
    ).toBe(false);
    expect(
      stepOf({ ...joined, kind: EdgeKind.Launch }, before, provenance)[0]?.scope.has(slotOf(ADto)),
    ).toBe(false);
    expect(
      stepOf({ ...joined, join: undefined }, before, provenance)[0]?.scope.has(slotOf(ADto)),
    ).toBe(false);
    expect(stepOf(joined, before, provenance)[0]?.scope.has(slotOf(ADto))).toBe(true);
    expect(
      stepOf(
        { ...joined, kind: EdgeKind.Next, writes: [valueWrite(BDto, false)] },
        before,
        provenance,
      )[0]?.scope.has(slotOf(BDto)),
    ).toBe(true);
  });

  it("the values a join writes, with the branches that give each; none for an edge that is no join", () => {
    const joined = joinEdge([aGroup, bGroup]);
    const other: FlowEdge = { ...joined, kind: EdgeKind.Next };
    const without: FlowEdge = { ...joined, join: undefined };

    const found = joinValueWrites([other, without, joined]);

    expect(
      found.map((one) => [one.edge, slotOfValue(one.write.shape as never), one.producers]),
    ).toEqual([
      [joined, slotOf(ADto), ["a-agent"]],
      [joined, slotOf(BDto), ["b-agent"]],
    ]);
    expect(joinValueWrites([])).toEqual([]);
  });
});

describe("#1457 the answers a failed launch settled", () => {
  const settledEdge = (
    settled: readonly JoinGroup[] | undefined,
    kind = EdgeKind.JoinError,
  ): FlowEdge => ({
    from: named("launcher-agent"),
    to: named("handler-action"),
    kind,
    writes: [],
    ...(settled === undefined ? {} : { settled }),
  });
  const oneGroup = (
    producers: readonly string[],
    shape: JoinGroup["shape"],
    isSeveral: boolean,
    slot: SlotKey,
  ): JoinGroup => ({
    slot,
    producers: producers.map(named),
    isSeveral,
    ...(shape === undefined ? {} : { shape }),
  });
  const none = provenanceOf({});

  it("each answer is one value the path may or may not hold; a list is the finished items' list", () => {
    const before = scopeOf([[slotOf(CDto), current(["start"])]]);
    const groups = [
      oneGroup(["a-agent"], ADto, false, slotOf(ADto)),
      oneGroup(["b-agent", "c-agent"], listOf(BDto), true, slotOfValue(listOf(BDto))),
      oneGroup(["d-agent"], undefined, false, "join:none" as SlotKey),
    ];

    const [only, ...more] = stepOf(settledEdge(groups), before, none);

    expect(more).toEqual([]);
    expect(only?.scope.get(slotOf(ADto))).toStrictEqual({
      status: SlotStatus.Maybe,
      producers: ["a-agent"],
      builtFrom: [],
      count: 1,
    });
    expect(only?.scope.get(slotOfValue(listOf(BDto)))).toStrictEqual({
      status: SlotStatus.Current,
      producers: ["b-agent", "c-agent"],
      builtFrom: [],
      count: 2,
    });
    expect(only?.scope.has("join:none" as SlotKey)).toBe(false);
    expect(only?.scope.get(slotOf(CDto))).toEqual(current(["start"]));
  });

  it("a value the scope holds already stays as it is; one that is outdated or maybe is a maybe", () => {
    const before = scopeOf([
      [slotOf(ADto), current(["x-agent"], [slotOf(CDto)])],
      [slotOf(BDto), { ...current(["y-agent"]), status: SlotStatus.Outdated }],
      [slotOf(DDto), { ...current(["y-agent"]), status: SlotStatus.Maybe, count: 1 }],
    ]);
    const groups = [
      oneGroup(["a-agent"], ADto, false, slotOf(ADto)),
      oneGroup(["b-agent"], BDto, false, slotOf(BDto)),
      oneGroup(["d-agent"], DDto, false, slotOf(DDto)),
    ];

    const [only] = stepOf(settledEdge(groups), before, none);

    expect(only?.scope.get(slotOf(ADto))).toEqual(current(["x-agent"], [slotOf(CDto)]));
    expect(only?.scope.get(slotOf(BDto))?.status).toBe(SlotStatus.Maybe);
    expect(only?.scope.get(slotOf(BDto))?.producers).toEqual(["b-agent"]);
    expect(only?.scope.get(slotOf(DDto))?.status).toBe(SlotStatus.Maybe);
  });

  it("only an error edge of a launch has settled answers; the launching step's values are kept", () => {
    const before = scopeOf([[slotOf(CDto), current(["start"])]]);
    const groups = [oneGroup(["a-agent"], ADto, false, slotOf(ADto))];

    expect(stepOf(settledEdge(undefined), before, none)[0]?.scope.size).toBe(1);
    expect(
      stepOf(settledEdge(groups, EdgeKind.Next), before, none)[0]?.scope.has(slotOf(ADto)),
    ).toBe(false);
    expect(
      stepOf(settledEdge(groups, EdgeKind.Join), before, none)[0]?.scope.has(slotOf(ADto)),
    ).toBe(false);
    expect(
      stepOf(
        { ...settledEdge(groups), writes: [valueWrite(DDto, false)] },
        before,
        none,
      )[0]?.scope.has(slotOf(DDto)),
    ).toBe(true);
  });
});

describe("#1457 what a quorum join gives", () => {
  @Agent({
    name: "quorum-a-agent",
    description: "a",
    prompt: inline("a"),
    model: "moonshotai/kimi-k2.6",
    input: { c: CDto },
    output: ADto,
  })
  class QuorumAAgent {}
  @Agent({
    name: "quorum-b-agent",
    description: "b",
    prompt: inline("b"),
    model: "moonshotai/kimi-k2.6",
    input: { c: CDto },
    output: BDto,
  })
  class QuorumBAgent {}
  @Agent({
    name: "quorum-oneof-agent",
    description: "one of",
    prompt: inline("o"),
    model: "moonshotai/kimi-k2.6",
    input: { c: CDto },
    output: oneOf(CDto, DDto),
  })
  class QuorumOneOfAgent {}
  @Agent({
    name: "quorum-list-agent",
    description: "list",
    prompt: inline("l"),
    model: "moonshotai/kimi-k2.6",
    input: { c: CDto },
    output: listOf(EDto),
  })
  class QuorumListAgent {}

  const nodeOf: NodeLookup = (nodeName) => {
    const found: Record<string, unknown> = {
      "quorum-a-agent": ADto,
      "quorum-b-agent": BDto,
      "quorum-oneof-agent": oneOf(CDto, DDto),
      "quorum-list-agent": listOf(EDto),
    };
    const output = found[nodeName];
    return output === undefined
      ? undefined
      : asFixture<FlowNode>({
          name: nodeName,
          declaration: { kind: ComponentKind.Agent, options: { output, input: {} } },
        });
  };
  const launch = (more: Partial<FlowLaunch> = {}): FlowLaunch =>
    launchOf({
      branches: [branch("quorum-a-agent"), branch("quorum-b-agent")],
      listed: [named("quorum-a-agent"), named("quorum-b-agent")],
      ...more,
    });

  it("whole: every launched agent is needed, never per item", () => {
    expect(isWholeQuorum(launch(), { kind: "count", min: 2 } as never)).toBe(true);
    expect(isWholeQuorum(launch(), { kind: "count", min: 1 } as never)).toBe(false);
    expect(isWholeQuorum(launch({ items: listOf(ADto) }), { kind: "count", min: 2 } as never)).toBe(
      false,
    );
  });

  it("a quorum of all gives the join's values; one of fewer leaves a single answer out, never a list nor what no value carries", () => {
    const wide = launch({
      branches: [
        branch("quorum-a-agent"),
        branch("quorum-b-agent", 2),
        branch("quorum-oneof-agent"),
        branch("quorum-list-agent"),
      ],
      listed: [
        "quorum-a-agent",
        "quorum-b-agent",
        "quorum-b-agent",
        "quorum-oneof-agent",
        "quorum-list-agent",
      ].map(named),
    });
    const whole = countQuorumGroupsOf(wide, { kind: "count", min: 5 } as never, nodeOf);
    const part = countQuorumGroupsOf(wide, { kind: "count", min: 2 } as never, nodeOf);

    const shapes = (groups: typeof whole) => groups.map((group) => [group.slot, group.shape]);
    expect(shapes(whole)).toEqual(
      [
        ["list:BDto", listOf(BDto)],
        ["list:EDto", listOf(EDto)],
        ["join:oneOf(CDto, DDto)", undefined],
        ["ADto", ADto],
      ].sort(bySlot),
    );
    expect(shapes(part)).toEqual(
      [
        ["list:BDto", listOf(BDto)],
        ["list:EDto", listOf(EDto)],
        ["join:oneOf(CDto, DDto)", undefined],
        ["ADto", optional(ADto)],
      ].sort(bySlot),
    );
  });

  it("a value that may be absent already is not wrapped again", () => {
    const optionalBranch = launch({
      branches: [branch("quorum-a-agent", 1, true), branch("quorum-b-agent")],
    });

    const groups = countQuorumGroupsOf(optionalBranch, { kind: "count", min: 1 } as never, nodeOf);

    expect(
      groups.find((group) => group.producers.includes(named("quorum-a-agent")))?.shape,
    ).toEqual(optional(ADto));
    expect(
      groups.find((group) => group.producers.includes(named("quorum-b-agent")))?.shape,
    ).toEqual(optional(BDto));
  });

  it("a group's values are the join's its own agents give, present; a list stays a list, a quorum's optional is required", () => {
    const optionalBranch = launch({
      branches: [
        branch("quorum-a-agent", 1, true),
        branch("quorum-b-agent"),
        branch("quorum-list-agent"),
        branch("quorum-oneof-agent"),
      ],
    });

    const groups = groupQuorumGroupsOf(
      optionalBranch,
      ["quorum-a-agent", "quorum-list-agent", "quorum-oneof-agent"].map(named),
      nodeOf,
    );

    expect(groups.map((group) => [group.slot, group.shape, group.producers])).toEqual(
      [
        ["ADto", ADto, ["quorum-a-agent"]],
        ["list:EDto", listOf(EDto), ["quorum-list-agent"]],
        ["join:oneOf(CDto, DDto)", undefined, ["quorum-oneof-agent"]],
      ].sort(bySlot),
    );
  });

  it("a value the group's agents share with others lists only the group's", () => {
    const shared = launch({
      branches: [branch("quorum-a-agent", 2), branch("quorum-b-agent")],
      listed: ["quorum-a-agent", "quorum-a-agent", "quorum-b-agent"].map(named),
    });
    const sameOutput = (nodeName: ComponentName) =>
      nodeName === "quorum-b-agent" ? nodeOf("quorum-a-agent" as ComponentName) : nodeOf(nodeName);

    const groups = groupQuorumGroupsOf(shared, [named("quorum-a-agent")], sameOutput);

    expect(groups.map((group) => group.producers)).toEqual([["quorum-a-agent"]]);
    expect(groups[0]?.isSeveral).toBe(true);
    expect(
      groupQuorumGroupsOf(shared, [named("quorum-b-agent")], nodeOf).map(
        (group) => group.producers,
      ),
    ).toEqual([["quorum-b-agent"]]);
    expect(groupQuorumGroupsOf(shared, [named("nobody-agent")], nodeOf)).toEqual([]);
  });

  it("a group's targets by their names; a class that is declared by none keeps its own", () => {
    class UndeclaredThing {
      readonly marker = "plain";
    }
    const anonymous = (() =>
      class {
        readonly marker = "anonymous";
      })();

    expect(groupTargetNames([QuorumAAgent, UndeclaredThing, anonymous])).toEqual([
      "quorum-a-agent",
      "UndeclaredThing",
      "(anonymous class)",
    ]);
  });
});
