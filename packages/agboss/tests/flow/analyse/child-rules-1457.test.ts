import { describe, expect, it } from "vitest";
import { Text } from "../../../src/dto/index.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { listOf } from "../../../src/flow/dto-wrappers.js";
import type { ComponentName } from "../../../src/flow/registry.js";
import { StartChoice } from "../../../src/flow/analyse/children.js";
import { EdgeKind } from "../../../src/flow/analyse/flow-graph.js";
import {
  slotOfDto,
  slotOfField,
  SlotStatus,
  type SlotKey,
  type SlotState,
} from "../../../src/flow/analyse/scope.js";
import { childRules, entryLabel, startLabel } from "../../../src/flow/analyse/rules/children.js";

/**
 * #1457 (shard `flow-launch`): the start rules of child workflows, called on choices written as the data they are: each
 * violation's code, its exact message and the node it names.
 */

class CompanyDto {
  @Text({ prompt: "c" })
  company!: string;
}
class JobDto {
  @Text({ prompt: "j" })
  job!: string;
}
class PersonDto {
  @Text({ prompt: "p" })
  person!: string;
}

const named = (text: string): ComponentName => text as never;
const field = (name: string, shape: unknown, isRequired = true) => {
  const { slot, isList } = slotOfField(shape as never);
  return asFixture<{
    name: string;
    shape: never;
    slot: SlotKey;
    isRequired: boolean;
    isList: boolean;
  }>({ name, shape, slot, isRequired, isList });
};
const startOf = (name: string, fields: readonly ReturnType<typeof field>[]) =>
  asFixture<Parameters<typeof startLabel>[0]>({
    name: named(name),
    component: class {
      readonly marker = "start";
    },
    fields,
  });

const stateOf = (status: SlotStatus, count = 1): SlotState => ({
  status,
  producers: [],
  builtFrom: [],
  count,
});

const WHOLE = startOf("check-workflow-start", [field("check-workflow-start", CompanyDto)]);
const MAP = startOf("map-workflow-start", [
  field("company", CompanyDto),
  field("job", JobDto),
  field("person", PersonDto, false),
]);

describe("#1457 how a message names a start and an entry", () => {
  it("a start that takes one whole input shows it; any other shows its fields", () => {
    expect(startLabel(WHOLE)).toBe("check-workflow-start (CompanyDto)");
    expect(startLabel(MAP)).toBe(
      "map-workflow-start ({ company: CompanyDto, job: JobDto, person: PersonDto })",
    );
    expect(startLabel(startOf("one-workflow-start", [field("company", CompanyDto)]))).toBe(
      "one-workflow-start ({ company: CompanyDto })",
    );
    expect(
      startLabel(
        startOf("two-workflow-start", [
          field("two-workflow-start", CompanyDto),
          field("job", JobDto),
        ]),
      ),
    ).toBe("two-workflow-start ({ two-workflow-start: CompanyDto, job: JobDto })");
    expect(startLabel(startOf("none-workflow-start", []))).toBe("none-workflow-start ({  })");
  });
});

const entry = (more: object = {}) => ({
  edge: { from: named("from-agent"), to: named("child-workflow"), kind: EdgeKind.Next, writes: [] },
  child: { name: named("child-workflow"), starts: [WHOLE, MAP] },
  isPerItem: false,
  candidates: [],
  ...more,
});

const choice = (more: object = {}) =>
  ({ entry: entry(), choice: StartChoice.NoMatch, starts: [], arriving: [], ...more }) as never;

const contextOf = (
  children: readonly unknown[],
  scopes: Readonly<Record<string, readonly [string, string | undefined][]>> = {},
) =>
  ({
    children,
    dataflow: {
      scopes: new Map(
        Object.entries(scopes).map(([node, states]) => [
          named(node),
          {
            states: new Map(
              states.map(([key, parent]) => [
                key,
                {
                  key,
                  scope: new Map(),
                  depth: 0,
                  ...(parent === undefined
                    ? {}
                    : {
                        parent: {
                          node: named(parent.split("#")[0] ?? ""),
                          key: parent.split("#")[1] ?? "",
                        },
                      }),
                },
              ]),
            ),
          },
        ]),
      ),
    },
  }) as never;

const shown = (found: readonly { code: string; message: string; nodes: readonly string[] }[]) =>
  found.map(({ code, message, nodes }) => ({ code, message, nodes: [...nodes] }));

describe("#1457 an edge into a child that no start takes", () => {
  it("the entry is named by its edge, a per-item one says so", () => {
    expect(entryLabel(choice())).toBe("from-agent → child-workflow");
    expect(entryLabel(choice({ entry: entry({ isPerItem: true }) }))).toBe(
      "from-agent → child-workflow per item",
    );
  });

  it("names the value, the starts and the child", () => {
    const found = childRules(contextOf([choice({ entry: entry({ value: JobDto }) })]));

    expect(shown(found)).toEqual([
      {
        code: "graph.no-matching-start",
        message:
          "from-agent → child-workflow: no start takes JobDto — its starts: check-workflow-start (CompanyDto), map-workflow-start ({ company: CompanyDto, job: JobDto, person: PersonDto }); return a value one of them takes right before it, or give the child a start that takes it",
        nodes: ["child-workflow"],
      },
    ]);
  });

  it("a per-item edge names the item; an edge that brings no value says so", () => {
    const item = childRules(
      contextOf([choice({ entry: entry({ value: listOf(JobDto), isPerItem: true }) })]),
    );
    const none = childRules(contextOf([choice()]));

    expect(item[0]?.message).toContain(
      "from-agent → child-workflow per item: no start takes listOf(JobDto) (the item) — its starts:",
    );
    expect(none[0]?.message).toContain(
      "from-agent → child-workflow: the path into it brings no value to choose one of its starts by — its starts:",
    );
  });
});

describe("#1457 an edge into a child that two starts take alike", () => {
  const ambiguous = (starts: readonly unknown[], more: object = {}) =>
    choice({ choice: StartChoice.Ambiguous, starts, entry: entry(more) });

  it("both, with the value and the fix", () => {
    const found = childRules(contextOf([ambiguous([WHOLE, MAP], { value: CompanyDto })]));

    expect(shown(found)).toEqual([
      {
        code: "graph.ambiguous-start",
        message:
          "from-agent → child-workflow: check-workflow-start and map-workflow-start both take CompanyDto — a start is chosen by class: make one start's input a subclass (class QuickCheckRequestDto extends CompanyDto {})",
        nodes: ["child-workflow"],
      },
    ]);
  });

  it("all of three; without a value, 'the value'", () => {
    const third = startOf("third-workflow-start", [field("third-workflow-start", CompanyDto)]);
    const found = childRules(contextOf([ambiguous([WHOLE, MAP, third])]));

    expect(found[0]?.message).toBe(
      "from-agent → child-workflow: check-workflow-start and map-workflow-start and third-workflow-start all take the value — a start is chosen by class: make one start's input a subclass (class QuickCheckRequestDto extends the value {})",
    );
  });
});

describe("#1457 the chosen start's required fields on every path the edge brings", () => {
  const scopes = {
    "root-start": [["root", undefined]] as [string, string | undefined][],
    "from-agent": [
      ["good", "root-start#root"],
      ["bad", "root-start#root"],
    ] as [string, string | undefined][],
  };
  const arriving = (...statuses: readonly (readonly [string, SlotState])[]) =>
    statuses.map(([key, state]) => ({
      from: { key, scope: new Map(), depth: 1 },
      scope: new Map([[slotOfDto(CompanyDto), state]]),
    }));
  const chosen = (start: unknown, ways: readonly unknown[]) =>
    choice({ choice: StartChoice.Chosen, starts: [start], arriving: ways });

  const problem = (status: SlotStatus, count = 1, start = WHOLE) => {
    return childRules(
      contextOf(
        [
          chosen(
            start,
            arriving(["good", stateOf(SlotStatus.Current)], ["bad", stateOf(status, count)]),
          ),
        ],
        scopes,
      ),
    );
  };

  it("a value the path lacks or may lack is missing, one renewed since is outdated, several are several", () => {
    expect(shown(problem(SlotStatus.Absent))).toEqual([
      {
        code: "input.missing-on-path",
        message:
          "child-workflow ← check-workflow-start (CompanyDto) is not produced on the path root-start → from-agent → child-workflow — the child's scope starts with its start input only",
        nodes: ["child-workflow"],
      },
    ]);
    expect(problem(SlotStatus.Maybe)[0]?.code).toBe("input.missing-on-path");
    expect(shown(problem(SlotStatus.Outdated))[0]).toMatchObject({
      code: "input.outdated-on-path",
      message:
        "child-workflow ← check-workflow-start (CompanyDto) is outdated on the path root-start → from-agent → child-workflow — the child's scope starts with its start input only",
    });
    expect(shown(problem(SlotStatus.Current, 2))[0]).toMatchObject({
      code: "input.several-on-path",
      message:
        "child-workflow ← check-workflow-start (CompanyDto) gets several values on the path root-start → from-agent → child-workflow — the child's scope starts with its start input only",
    });
    expect(problem(SlotStatus.Current, 1)).toEqual([]);
  });

  it("a list takes several; a field of a map is named with its start; an optional field is never missing", () => {
    const listStart = startOf("list-workflow-start", [
      field("list-workflow-start", listOf(CompanyDto)),
    ]);
    const ways = arriving(["good", stateOf(SlotStatus.Current, 3)]);
    const none = arriving(["good", stateOf(SlotStatus.Absent)]);

    expect(
      childRules(
        contextOf(
          [
            chosen(listStart, [
              {
                ...ways[0],
                scope: new Map([
                  [slotOfField(listOf(CompanyDto) as never).slot, stateOf(SlotStatus.Current, 3)],
                ]),
              },
            ]),
          ],
          scopes,
        ),
      ),
    ).toEqual([]);
    expect(
      shown(childRules(contextOf([chosen(MAP, none)], scopes))).map((one) => one.message),
    ).toEqual([
      "child-workflow ← map-workflow-start.company (CompanyDto) is not produced on the path root-start → from-agent → child-workflow — the child's scope starts with its start input only",
      "child-workflow ← map-workflow-start.job (JobDto) is not produced on the path root-start → from-agent → child-workflow — the child's scope starts with its start input only",
    ]);
    expect(
      childRules(
        contextOf(
          [chosen(startOf("opt-workflow-start", [field("person", PersonDto, false)]), none)],
          scopes,
        ),
      ),
    ).toEqual([]);
  });

  it("the first way that is wrong is the one named; every way is looked at", () => {
    const found = childRules(
      contextOf(
        [
          chosen(WHOLE, [
            ...arriving(["good", stateOf(SlotStatus.Current)]),
            ...arriving(["bad", stateOf(SlotStatus.Absent)]),
            ...arriving(["good", stateOf(SlotStatus.Outdated)]),
          ]),
        ],
        scopes,
      ),
    );

    expect(found.map((one) => one.code)).toEqual(["input.missing-on-path"]);
  });

  it("only a chosen start has fields to check", () => {
    const bad = arriving(["bad", stateOf(SlotStatus.Absent)]);

    expect(
      childRules(
        contextOf(
          [choice({ choice: StartChoice.Ambiguous, starts: [WHOLE, MAP], arriving: bad })],
          scopes,
        ),
      ).map((one) => one.code),
    ).toEqual(["graph.ambiguous-start"]);
  });

  it("the same words once, however many edges say them", () => {
    const one = chosen(WHOLE, arriving(["bad", stateOf(SlotStatus.Absent)]));

    expect(childRules(contextOf([one, one, choice()], scopes)).map((found) => found.code)).toEqual([
      "input.missing-on-path",
      "graph.no-matching-start",
    ]);
  });
});
