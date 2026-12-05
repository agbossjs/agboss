import { describe, expect, it } from "vitest";
import { StepError } from "../../../src/core/error-families/step-errors.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { AGBossError } from "../../../src/core/errors.js";
import { Text } from "../../../src/dto/index.js";
import { listOf, oneOf } from "../../../src/flow/dto-wrappers.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { QuorumKind } from "../../../src/flow/ast.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import { EdgeKind, type FlowEdge, type FlowLaunch } from "../../../src/flow/analyse/flow-graph.js";
import { slotOfDto } from "../../../src/flow/analyse/scope.js";
import { launchRules } from "../../../src/flow/analyse/rules/launches.js";
import { quorumRules } from "../../../src/flow/analyse/rules/quorum.js";
import { WorkingCalendar } from "../../../src/index.js";
import { TEL_AVIV } from "../../calendar/helpers.js";
import { workDays, seconds } from "../../../src/units/index.js";
import { spanText } from "../../../src/units/working-time.js";

/**
 * #1457 (shard `flow-launch`): the launch rules and the quorum rules, called on contexts written as the data they are: each
 * violation's code, its exact message and the nodes it names.
 */

class ItemDto {
  @Text({ prompt: "i" })
  i!: string;
}
class OtherDto {
  @Text({ prompt: "o" })
  o!: string;
}
class FirstTarget {
  readonly marker = "first";
}
class SecondTarget {
  readonly marker = "second";
}

@WorkingCalendar({ name: "quorum-units-working-calendar", week: TEL_AVIV })
class QuorumCalendar {}

// a calendar of code is created by the quorum's workflow: its class is "listed" by being named
@WorkingCalendar({ name: "quorum-units-code-working-calendar" })
class QuorumCodeCalendar {
  resolveSchedule(): never {
    throw new Error("not called");
  }
}

const named = (text: string): ComponentName => text as never;
const shown = (found: readonly { code: string; message: string; nodes: readonly string[] }[]) =>
  found.map(({ code, message, nodes }) => ({ code, message, nodes: [...nodes] }));

const launchOf = (more: Partial<FlowLaunch> = {}): FlowLaunch => ({
  launcher: named("launcher-agent"),
  call: "inParallel",
  form: "in-parallel",
  branches: [],
  listed: [named("a-agent"), named("b-agent")],
  isRouterLaunch: false,
  ...more,
});

const branch = (node: string, more: object = {}) =>
  ({
    node: named(node),
    copies: 1,
    kind: ComponentKind.Agent,
    skip: [],
    isOptional: false,
    alwaysRuns: true,
    ...more,
  }) as never;

interface Parts {
  readonly launches?: readonly FlowLaunch[];
  readonly edges?: readonly FlowEdge[];
  readonly nodes?: ReadonlyMap<ComponentName, unknown>;
  readonly fields?: ReadonlyMap<ComponentName, readonly { readonly slot: unknown }[]>;
  readonly handlers?: readonly { launch: FlowLaunch; handler: { error: unknown } }[];
  readonly quorums?: readonly unknown[];
}

const contextOf = (parts: Parts) =>
  ({
    walked: {
      launches: parts.launches ?? [],
      joinErrorHandlers: parts.handlers ?? [],
      quorumJoins: parts.quorums ?? [],
    },
    graph: { edges: parts.edges ?? [], nodes: parts.nodes ?? new Map() },
    fields: parts.fields ?? new Map(),
  }) as never;

describe("#1457 the rules of a launch", () => {
  it("a branch listed with different skips: one violation per branch, naming the launcher", () => {
    const launch = launchOf({
      branches: [
        branch("a-agent", { skipDiffers: true }),
        branch("b-agent"),
        branch("c-agent", { skipDiffers: true }),
      ],
    });

    expect(shown(launchRules(contextOf({ launches: [launch] })))).toEqual([
      {
        code: "launch.skip-differs",
        message:
          "launcher-agent → inParallel(a-agent, b-agent): a-agent is listed more than once with different .onError(E, skip()) — give every copy the same skips",
        nodes: ["launcher-agent"],
      },
      {
        code: "launch.skip-differs",
        message:
          "launcher-agent → inParallel(a-agent, b-agent): c-agent is listed more than once with different .onError(E, skip()) — give every copy the same skips",
        nodes: ["launcher-agent"],
      },
    ]);
  });

  it("a per-item launch after a step that gives no list", () => {
    const launch = launchOf({
      call: "forEachItem",
      form: "for-each-item",
      listed: [named("a-agent")],
    });

    expect(shown(launchRules(contextOf({ launches: [launch] })))).toEqual([
      {
        code: "launch.for-each-item-no-list",
        message:
          "launcher-agent → forEachItem(a-agent): .forEachItem(…) runs the step once per item of the list the step before it gives — that step gives no list",
        nodes: ["launcher-agent"],
      },
    ]);
    expect(launchRules(contextOf({ launches: [launchOf({ form: "in-parallel" })] }))).toEqual([]);
  });

  it("a bound that throws needs a handler that catches LimitError.Items: its class, a parent of it, or Error", () => {
    const launch = launchOf({
      call: "forEachItem",
      form: "for-each-item",
      listed: [named("a-agent")],
      items: listOf(ItemDto),
      maxItems: 3,
    });
    const other = launchOf({
      call: "forEachItem",
      form: "for-each-item",
      items: listOf(ItemDto),
      maxItems: 3,
    });
    const fine = (error: unknown) =>
      launchRules(contextOf({ launches: [launch], handlers: [{ launch, handler: { error } }] }));
    const missing = {
      code: "launch.max-items-handler-required",
      message:
        "launcher-agent → forEachItem(a-agent): { maxItems } throws LimitError.Items past it — add .onError(LimitError.Items, …) (or LimitError, AGBossError) after the join",
      nodes: ["launcher-agent"],
    };

    expect(
      shown(launchRules(contextOf({ launches: [launch] }))).filter(
        (one) => one.code === missing.code,
      ),
    ).toEqual([missing]);
    for (const error of [LimitError.Items, LimitError, AGBossError, Error]) {
      expect(shown(fine(error)).map((one) => one.code)).not.toContain(missing.code);
    }
    for (const error of [StepError, LimitError.Visits, TypeError]) {
      expect(shown(fine(error)).map((one) => one.code)).toContain(missing.code);
    }
    // a handler of another launch is no handler of this one
    expect(
      shown(
        launchRules(
          contextOf({
            launches: [launch],
            handlers: [{ launch: other, handler: { error: LimitError.Items } }],
          }),
        ),
      ).map((one) => one.code),
    ).toContain(missing.code);
  });

  it("a per-item target reads its item; every other way a launch is written is left alone", () => {
    const launch = launchOf({
      call: "forEachItem",
      form: "for-each-item",
      listed: [named("a-agent")],
      items: listOf(ItemDto),
      branches: [branch("a-agent")],
    });
    const reading = new Map([[named("a-agent"), [{ slot: slotOfDto(ItemDto) }]]]);
    const readingOther = new Map([[named("a-agent"), [{ slot: slotOfDto(OtherDto) }]]]);

    const readingBoth = new Map([
      [named("a-agent"), [{ slot: slotOfDto(OtherDto) }, { slot: slotOfDto(ItemDto) }]],
    ]);

    expect(shown(launchRules(contextOf({ launches: [launch], fields: reading })))).toEqual([]);
    expect(shown(launchRules(contextOf({ launches: [launch], fields: readingBoth })))).toEqual([]);
    expect(shown(launchRules(contextOf({ launches: [launch], fields: readingOther })))).toEqual([
      {
        code: "launch.item-not-read",
        message:
          "a-agent runs once per ItemDto of listOf(ItemDto) (launcher-agent → forEachItem(a-agent)), but reads no ItemDto — add an input field of type ItemDto",
        nodes: ["a-agent"],
      },
    ]);
    expect(shown(launchRules(contextOf({ launches: [launch] }))).map((one) => one.code)).toEqual([
      "launch.item-not-read",
    ]);
    // a child workflow takes its item through a start; a list of several classes has no one item; no branch, no rule; another form
    expect(
      launchRules(
        contextOf({
          launches: [
            { ...launch, branches: [branch("a-agent", { kind: ComponentKind.Workflow })] },
          ],
        }),
      ),
    ).toEqual([]);
    expect(
      launchRules(contextOf({ launches: [{ ...launch, items: listOf(ItemDto, OtherDto) }] })),
    ).toEqual([]);
    expect(launchRules(contextOf({ launches: [{ ...launch, branches: [] }] }))).toEqual([]);
    expect(launchRules(contextOf({ launches: [{ ...launch, form: "in-parallel" }] }))).toEqual([]);
  });

  it("a branch continued elsewhere: its join continues it, once for each branch whatever the launches", () => {
    const first = launchOf({ branches: [branch("a-agent"), branch("b-agent")] });
    const second = launchOf({
      launcher: named("second-agent"),
      branches: [branch("a-agent")],
      listed: [named("a-agent")],
    });
    const leaving = (from: string): FlowEdge => ({
      from: named(from),
      to: named("x-action"),
      kind: EdgeKind.Next,
      writes: [],
    });

    expect(
      shown(launchRules(contextOf({ launches: [first, second], edges: [leaving("a-agent")] }))),
    ).toEqual([
      {
        code: "launch.branch-continued",
        message:
          'a-agent is a branch of launcher-agent → inParallel(a-agent, b-agent), so its join continues it — it is not continued anywhere else; make a second class (…options, name: "…") for the other path',
        nodes: ["a-agent"],
      },
    ]);
    expect(launchRules(contextOf({ launches: [first], edges: [leaving("c-agent")] }))).toEqual([]);
  });

  it("a join's value the branches cannot give: named after the launch, or after its group", () => {
    const launch = launchOf({ branches: [branch("a-agent")] });
    const joinEdge = (more: object): FlowEdge =>
      ({
        from: named("launcher-agent"),
        to: named("next-agent"),
        kind: EdgeKind.Join,
        writes: [],
        join: {
          launch,
          values: [],
          groups: [
            { slot: "x", producers: [], isSeveral: false, problem: "no list of lists" },
            { slot: "y", producers: [], isSeveral: false },
          ],
          ...more,
        },
      }) as never;
    const plain = joinEdge({});
    const grouped = joinEdge({ group: { targets: [named("a-agent"), named("b-agent")] } });
    const notJoin = { ...plain, kind: EdgeKind.Next } as FlowEdge;
    const noJoin = { ...plain, join: undefined } as FlowEdge;

    expect(shown(launchRules(contextOf({ edges: [plain, grouped, notJoin, noJoin] })))).toEqual([
      {
        code: "launch.unjoinable-output",
        message: "launcher-agent → inParallel(a-agent, b-agent): no list of lists",
        nodes: ["launcher-agent"],
      },
      {
        code: "launch.unjoinable-output",
        message:
          "launcher-agent → inParallel(a-agent, b-agent) .onGroup([a-agent, b-agent], …): no list of lists",
        nodes: ["launcher-agent"],
      },
    ]);
  });

  describe("a router that chooses many", () => {
    const routerNode = (name: string, kind: ComponentKind, routes: readonly object[]) =>
      ({
        name: named(name),
        kind,
        declaration: {
          kind,
          options: { decidedBy: "code", routes: routes.map((target) => target) },
        },
      }) as never;
    const launchOfRouter = (more: Partial<FlowLaunch> = {}) =>
      launchOf({
        launcher: named("pick-router"),
        isRouterLaunch: true,
        chooser: { routes: [named("first-agent"), named("first-agent")] },
        ...more,
      });
    const nodes = (kind: ComponentKind) =>
      new Map([
        [named("pick-router"), routerNode("pick-router", kind, [FirstTarget, SecondTarget])],
      ]);

    it("lists its routes once each and all of them: a mismatch and a duplicate, each naming the router", () => {
      const found = launchRules(
        contextOf({ launches: [launchOfRouter()], nodes: nodes(ComponentKind.Router) }),
      );

      expect(shown(found).map((one) => [one.code, one.nodes])).toEqual([
        ["router.duplicate-route", ["pick-router"]],
        ["router.routes-mismatch", ["pick-router"]],
      ]);
      expect(found[0]?.message).toBe(
        "pick-router: first-agent is listed twice in .chooseMany([…]) — list each target once",
      );
    });

    it("no rule where the launcher is no router, is unknown, or chooses nothing", () => {
      expect(
        launchRules(contextOf({ launches: [launchOfRouter()], nodes: nodes(ComponentKind.Agent) })),
      ).toEqual([]);
      expect(launchRules(contextOf({ launches: [launchOfRouter()] }))).toEqual([]);
      expect(
        launchRules(
          contextOf({
            launches: [launchOfRouter({ chooser: undefined })],
            nodes: nodes(ComponentKind.Router),
          }),
        ),
      ).toEqual([]);
    });
  });
});

describe("#1457 the rules of a quorum", () => {
  const count = (min: number, more: object = {}) =>
    ({ kind: QuorumKind.Count, min, ...more }) as never;
  const site = (launch: FlowLaunch, quorum: unknown) => ({
    node: named("join-node"),
    launch,
    quorum,
  });
  const rules = (
    ...sites: readonly { launch: FlowLaunch; quorum: unknown; node: ComponentName }[]
  ) => shown(quorumRules(contextOf({ quorums: sites, launches: [] })));

  it("min above the agents launched", () => {
    const launch = launchOf({ branches: [branch("a-agent"), branch("b-agent")] });

    expect(rules(site(launch, count(3)))).toEqual([
      {
        code: "flow.quorum-impossible",
        message:
          "launcher-agent → inParallel(a-agent, b-agent): .joinQuorum({ min: 3 }) needs 3 counted answers, but the launch runs 2 agents — lower min, or launch more",
        nodes: ["launcher-agent"],
      },
    ]);
    expect(rules(site(launch, count(2)))).toEqual([]);
    expect(rules(site(launch, count(1)))).toEqual([]);
  });

  it("min above the items a per-item launch takes: its bound, else none", () => {
    const perItem = (more: Partial<FlowLaunch>) =>
      launchOf({
        call: "forEachItem",
        form: "for-each-item",
        listed: [named("a-agent")],
        branches: [branch("a-agent")],
        items: listOf(ItemDto),
        ...more,
      });

    expect(rules(site(perItem({ maxItems: 2 }), count(3)))).toEqual([
      {
        code: "flow.quorum-impossible",
        message:
          "launcher-agent → forEachItem(a-agent): .joinQuorum({ min: 3 }) needs 3 counted answers, but the launch takes at most 2 items — lower min, or launch more",
        nodes: ["launcher-agent"],
      },
    ]);
    expect(rules(site(perItem({ takeFirst: 2 }), count(3))).map((one) => one.code)).toEqual([
      "flow.quorum-impossible",
    ]);
    expect(rules(site(perItem({ maxItems: 2 }), count(2)))).toEqual([]);
    expect(rules(site(perItem({}), count(30)))).toEqual([]);
  });

  it("a group that lists what the launch does not run, or more copies than it runs", () => {
    const launch = launchOf({
      branches: [branch("first-target", { copies: 2 }), branch("b-agent")],
    });
    const groups = (...targets: readonly (readonly (abstract new () => unknown)[])[]) =>
      ({
        kind: QuorumKind.Groups,
        groups: targets.map((one) => ({ targets: one, path: { steps: [] } })),
      }) as never;
    class Ghost {
      readonly marker = "ghost";
    }

    const found = rules(site(launch, groups([FirstTarget, FirstTarget, FirstTarget], [Ghost])));

    expect(found).toEqual([
      {
        code: "flow.quorum-impossible",
        message:
          "launcher-agent → inParallel(a-agent, b-agent): .onGroup([FirstTarget, FirstTarget, FirstTarget], …) lists FirstTarget, which the launch does not run — it can never complete; list targets of the launch",
        nodes: ["launcher-agent"],
      },
      {
        code: "flow.quorum-impossible",
        message:
          "launcher-agent → inParallel(a-agent, b-agent): .onGroup([Ghost], …) lists Ghost, which the launch does not run — it can never complete; list targets of the launch",
        nodes: ["launcher-agent"],
      },
    ]);
  });

  it("a group that needs more copies of an answer than the launch runs, and one that fits", () => {
    const launch = launchOf({ branches: [branch("FirstTarget", { copies: 2 })] });
    const groups = (targets: readonly (abstract new () => unknown)[]) =>
      ({ kind: QuorumKind.Groups, groups: [{ targets, path: { steps: [] } }] }) as never;

    expect(rules(site(launch, groups([FirstTarget, FirstTarget])))).toEqual([]);
    expect(rules(site(launch, groups([FirstTarget])))).toEqual([]);
    expect(rules(site(launch, groups([FirstTarget, FirstTarget, FirstTarget])))).toEqual([
      {
        code: "flow.quorum-impossible",
        message:
          "launcher-agent → inParallel(a-agent, b-agent): .onGroup([FirstTarget, FirstTarget, FirstTarget], …) needs 3 counted FirstTarget answers, but the launch runs 2 — it can never complete",
        nodes: ["launcher-agent"],
      },
    ]);
  });

  it("a per-item launch answers as often as its bound allows, any number when it has none", () => {
    const perItem = (more: Partial<FlowLaunch>) =>
      launchOf({
        call: "forEachItem",
        form: "for-each-item",
        branches: [branch("FirstTarget")],
        items: listOf(ItemDto),
        ...more,
      });
    const groups = (n: number) =>
      ({
        kind: QuorumKind.Groups,
        groups: [{ targets: Array.from({ length: n }, () => FirstTarget), path: { steps: [] } }],
      }) as never;

    expect(rules(site(perItem({ maxItems: 2 }), groups(2)))).toEqual([]);
    expect(rules(site(perItem({ maxItems: 2 }), groups(3))).map((one) => one.code)).toEqual([
      "flow.quorum-impossible",
    ]);
    expect(rules(site(perItem({}), groups(50)))).toEqual([]);
  });

  it("a working-time deadline needs the calendar that counts it, and a valid one", () => {
    const launch = launchOf({ branches: [branch("a-agent"), branch("b-agent")] });
    const deadline = workDays(5);
    class NotACalendar {
      readonly marker = "plain";
    }

    expect(rules(site(launch, count(1, { deadline })))).toEqual([
      {
        code: "calendar.required-for-working-duration",
        message: `launcher-agent → inParallel(a-agent, b-agent): .joinQuorum({ deadline: ${spanText(deadline)} }) is working time and needs the calendar that counts it — add calendar: YourWorkingCalendar (a @WorkingCalendar class)`,
        nodes: ["launcher-agent"],
      },
    ]);
    const groupsQuorum = { kind: QuorumKind.Groups, groups: [], deadline } as never;
    expect(rules(site(launch, groupsQuorum)).map((one) => one.message)).toEqual([
      `launcher-agent → inParallel(a-agent, b-agent): .joinQuorumGroups({ deadline: ${spanText(deadline)} }) is working time and needs the calendar that counts it — add calendar: YourWorkingCalendar (a @WorkingCalendar class)`,
    ]);
    expect(
      rules(site(launch, count(1, { deadline, calendar: NotACalendar }))).map((one) => one.code),
    ).toEqual(["working-calendar.invalid"]);
    expect(rules(site(launch, count(1, { deadline: seconds(30) })))).toEqual([]);
    // a calendar the quorum names is made by its workflow: it needs no listing
    expect(rules(site(launch, count(1, { deadline, calendar: QuorumCalendar })))).toEqual([]);
    expect(rules(site(launch, count(1, { deadline, calendar: QuorumCodeCalendar })))).toEqual([]);
    expect(rules(site(launch, count(1)))).toEqual([]);
  });

  it("one violation for the same words, however many joins say them", () => {
    const launch = launchOf({ branches: [branch("a-agent"), branch("b-agent")] });

    expect(rules(site(launch, count(3)), site(launch, count(3)))).toHaveLength(1);
    expect(rules(site(launch, count(3)), site(launch, count(4)))).toHaveLength(2);
  });

  it("an arbiter's rules are the launch's too", () => {
    const launch = launchOf({ branches: [branch("a-agent")] });

    expect(quorumRules(contextOf({ launches: [launch] }))).toEqual([]);
  });
});
