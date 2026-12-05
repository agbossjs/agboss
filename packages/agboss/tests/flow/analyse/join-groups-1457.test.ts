import { describe, expect, it } from "vitest";
import { WorkflowFinishTextDto } from "../../../src/dto/standard/framework.js";
import { listOf, oneOf, optional } from "../../../src/flow/dto-wrappers.js";
import type { FlowLaunch, FlowNode, LaunchBranch } from "../../../src/flow/analyse/flow-graph.js";
import {
  joinGroupsOf,
  producersOfSlot,
  valuesOfGroups,
  type JoinGroup,
} from "../../../src/flow/analyse/join-groups.js";
import type { SlotKey } from "../../../src/flow/analyse/scope.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { OfferDraftDto, OfferSentDto, ShortlistDto } from "../fixtures/dtos.js";

/** #1457 (shard `flow-data`): what the join of a launch gives, group by group. */

const name = (text: string): ComponentName => text as ComponentName;

const branch = (node: string, copies = 1, isOptional = false): LaunchBranch =>
  ({
    node: name(node),
    copies,
    kind: ComponentKind.Action,
    skip: [],
    isOptional,
    alwaysRuns: !isOptional,
  }) as never;

const launchOf = (branches: readonly LaunchBranch[], more: object = {}): FlowLaunch =>
  ({
    launcher: name("launcher"),
    call: "inParallel",
    form: "in-parallel",
    branches,
    listed: branches.map((one) => one.node),
    isRouterLaunch: false,
    ...more,
  }) as never;

const nodes = (outputs: Readonly<Record<string, unknown>>) => {
  const table = new Map<string, FlowNode>(
    Object.entries(outputs).map(([node, output]) => [
      node,
      {
        name: name(node),
        kind: ComponentKind.Action,
        declaration: {
          kind: ComponentKind.Action,
          options: output === undefined ? {} : { output },
        },
      } as never,
    ]),
  );
  return (node: ComponentName): FlowNode | undefined => table.get(node);
};

describe("joinGroupsOf", () => {
  it("gives a class one branch returns as that class, and an optional branch's as optional", () => {
    const groups = joinGroupsOf(
      launchOf([branch("a-worker"), branch("b-worker", 1, true)]),
      nodes({ "a-worker": OfferDraftDto, "b-worker": OfferSentDto }),
    );
    expect(groups).toEqual([
      { slot: "OfferDraftDto", producers: ["a-worker"], isSeveral: false, shape: OfferDraftDto },
      {
        slot: "OfferSentDto",
        producers: ["b-worker"],
        isSeveral: false,
        shape: optional(OfferSentDto),
      },
    ]);
  });

  it("gives a text agent's reply and skips a branch with no output or no node", () => {
    const table = new Map<string, FlowNode>([
      [
        "talker",
        {
          name: name("talker"),
          kind: ComponentKind.Agent,
          declaration: { kind: ComponentKind.Agent, options: {} },
        } as never,
      ],
    ]);
    const lookup = (node: ComponentName): FlowNode | undefined =>
      table.get(node) ?? nodes({ quiet: undefined })(node);
    const groups = joinGroupsOf(
      launchOf([branch("talker"), branch("quiet"), branch("missing")]),
      lookup,
    );
    expect(groups.map((one) => [one.slot, one.producers, one.shape])).toEqual([
      ["WorkflowFinishTextDto", ["talker"], WorkflowFinishTextDto],
    ]);
  });

  it("gives several branches of one class a list, producers sorted", () => {
    const groups = joinGroupsOf(
      launchOf([branch("z-worker"), branch("a-worker")]),
      nodes({ "z-worker": OfferDraftDto, "a-worker": OfferDraftDto }),
    );
    expect(groups).toEqual([
      {
        slot: "list:OfferDraftDto",
        producers: ["a-worker", "z-worker"],
        isSeveral: true,
        shape: listOf(OfferDraftDto),
      },
    ]);
  });

  it("gives a per-item launch's or a repeated branch's class a list", () => {
    const byItem = joinGroupsOf(
      launchOf([branch("worker")], { items: listOf(ShortlistDto) }),
      nodes({ worker: OfferDraftDto }),
    );
    expect(byItem.map((one) => [one.slot, one.isSeveral])).toEqual([["list:OfferDraftDto", true]]);
    const copies = joinGroupsOf(launchOf([branch("worker", 2)]), nodes({ worker: OfferDraftDto }));
    expect(copies.map((one) => [one.slot, one.isSeveral])).toEqual([["list:OfferDraftDto", true]]);
  });

  it("gives a list a branch returns once as it is, not several", () => {
    const list = listOf(OfferDraftDto);
    const [group] = joinGroupsOf(launchOf([branch("lister")]), nodes({ lister: list }));
    expect(group).toStrictEqual({
      slot: "list:OfferDraftDto",
      producers: ["lister"],
      isSeveral: false,
      shape: list,
    });
  });

  it("says a list returned several times has no join value", () => {
    const [group] = joinGroupsOf(
      launchOf([branch("b-lister"), branch("a-lister")]),
      nodes({ "b-lister": listOf(OfferDraftDto), "a-lister": listOf(OfferDraftDto) }),
    );
    expect(group).toStrictEqual({
      slot: "join:listOf(OfferDraftDto)",
      producers: ["a-lister", "b-lister"],
      isSeveral: true,
      problem:
        "a-lister, b-lister gives listOf(OfferDraftDto), several times — a join holds no list of lists; launch it once, or give it one value per run",
    });
  });

  it("says a oneOf returned by a branch has no join value, once or several times", () => {
    const either = oneOf(OfferSentDto, OfferDraftDto);
    const [once] = joinGroupsOf(launchOf([branch("chooser")]), nodes({ chooser: either }));
    expect(once).toStrictEqual({
      slot: "join:oneOf(OfferDraftDto, OfferSentDto)",
      producers: ["chooser"],
      isSeveral: false,
      problem:
        "chooser gives oneOf(OfferDraftDto, OfferSentDto) — a join takes one class per branch; branch it with .toOneOf([…]) on its agent instead",
    });
    const [many] = joinGroupsOf(launchOf([branch("chooser", 2)]), nodes({ chooser: either }));
    expect(many?.isSeveral).toBe(true);
    expect(many?.problem).toBeUndefined();
    expect(many?.slot).toBe("list:oneOf(OfferDraftDto,OfferSentDto)");
  });

  it("orders the groups by slot, whatever the order of the branches", () => {
    const groups = joinGroupsOf(
      launchOf([branch("z-worker"), branch("a-worker")]),
      nodes({ "z-worker": OfferSentDto, "a-worker": ShortlistDto }),
    );
    expect(groups.map((one) => one.slot)).toEqual(["OfferSentDto", "ShortlistDto"]);
    const reversed = joinGroupsOf(
      launchOf([branch("a-worker"), branch("z-worker")]),
      nodes({ "z-worker": OfferSentDto, "a-worker": ShortlistDto }),
    );
    expect(reversed.map((one) => one.slot)).toEqual(["OfferSentDto", "ShortlistDto"]);
  });
});

describe("what a join writes and who gives it", () => {
  const groups: readonly JoinGroup[] = [
    {
      slot: "OfferDraftDto" as SlotKey,
      producers: [name("a")],
      isSeveral: false,
      shape: OfferDraftDto,
    },
    { slot: "join:x" as SlotKey, producers: [name("b")], isSeveral: false, problem: "no" },
  ];

  it("writes one plain value per group that has a shape", () => {
    expect(valuesOfGroups(groups)).toStrictEqual([{ shape: OfferDraftDto, isCase: false }]);
  });

  it("names the producers of the group of a slot, else every branch sorted", () => {
    const launch = launchOf([branch("z"), branch("m"), branch("a")]);
    expect(producersOfSlot(launch, groups, "OfferDraftDto" as SlotKey)).toEqual(["a"]);
    expect(producersOfSlot(launch, groups, "Other" as SlotKey)).toEqual(["a", "m", "z"]);
  });
});
