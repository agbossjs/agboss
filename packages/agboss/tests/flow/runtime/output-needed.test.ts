/** #1621 — who needs what a skipped undo action would have given: asked of the graph before the flow goes on without it. */
import { describe, expect, it } from "vitest";
import {
  Action,
  Application,
  DecidedBy,
  Router,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  listOf,
  oneOf,
  optional,
} from "../../../src/index.js";
import { Text } from "../../../src/dto/index.js";
import {
  assertOutputNotNeeded,
  needingOutputOf,
} from "../../../src/flow/runtime/compensation/output-needed.js";
import type { ScopeRecords } from "../../../src/flow/runtime/records.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { EdgeKind } from "../../../src/flow/analyse/flow-graph.js";
import { slotOfDto } from "../../../src/flow/analyse/scope.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { defined } from "../../../src/testing/defined.js";
import { TestEnvironment } from "../../../src/testing/environment.js";
import { days, seconds } from "../../../src/units/index.js";
import { onStart, toAction } from "../../helpers/flow.js";
import { TEST_BUDGETS } from "../fixtures/budgets.js";

class AskDto {
  @Text({ prompt: "what is asked" }) text!: string;
}
class NoteDto {
  @Text({ prompt: "a note" }) text!: string;
}
class OtherNoteDto {
  @Text({ prompt: "another note" }) other!: string;
}

const base = {
  description: "A step",
  effect: "read-only",
  timeout: seconds(5),
  input: { ask: AskDto },
} as const;

@Action({ ...base, name: "need-give-action", output: NoteDto })
class Give {
  execute(): NoteDto {
    return { text: "given" };
  }
}
@Action({ ...base, name: "need-renew-action", output: NoteDto })
class Renew {
  execute(): NoteDto {
    return { text: "renewed" };
  }
}
@Action({ ...base, name: "need-none-action" })
class GiveNone {
  execute(): void {
    return;
  }
}
@Action({ ...base, name: "need-either-action", output: oneOf(NoteDto, OtherNoteDto) })
class GiveEither {
  execute(): NoteDto {
    return { text: "either" };
  }
}
@Action({ ...base, name: "need-list-action", output: listOf(NoteDto) })
class GiveList {
  execute(): NoteDto[] {
    return [{ text: "one" }];
  }
}
@Action({ ...base, name: "need-other-action", output: OtherNoteDto })
class GiveOther {
  execute(): OtherNoteDto {
    return { other: "other" };
  }
}
@Action({ ...base, name: "need-tell-action", input: { note: optional(NoteDto) } })
class Tell {
  execute(): void {
    return;
  }
}
@Action({ ...base, name: "need-book-action", input: { note: NoteDto } })
class Book {
  execute(): void {
    return;
  }
}
@Action({ ...base, name: "need-book-other-action", input: { note: OtherNoteDto } })
class BookOther {
  execute(): void {
    return;
  }
}
@Router({
  name: "need-way-router",
  description: "Which way",
  decidedBy: DecidedBy.Code,
  timeout: seconds(5),
  maxVisits: 1,
  input: { ask: AskDto },
  routes: [Renew, Tell],
})
class Way {
  route(): unknown {
    return Tell;
  }
}

const start = (name: string) => {
  @WorkflowStart({ name: `${name}-workflow-start`, description: "Asks", input: AskDto })
  class Start {}
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: "Done", output: AskDto })
  class Finish {}
  return { Start, Finish } as const;
};
type Flow = Parameters<typeof Workflow>[0]["flow"];

/** The runtime graph of a workflow of its own with these paths. */
async function graphOf(name: string, flowOf: (ends: ReturnType<typeof start>) => Flow) {
  @Workflow({
    name: `${name}-workflow`,
    version: "1.0.0",
    runTtl: days(1),
    historyTtl: Ttl.Forever,
    flow: flowOf(start(name)),
  })
  class Needing {}
  @Application({
    name: `${name}-application`,
    version: "1.0.0",
    workflows: [Needing],
    budgets: TEST_BUDGETS,
  })
  class NeedingApplication {}
  const environment = await TestEnvironment.of(NeedingApplication);
  return defined(environment.assembled.workflows[0]).graph;
}
type Graph = Awaited<ReturnType<typeof graphOf>>;

const nodeOf = (graph: Graph, id: string) => defined(graph.nodes.get(id));
const NOTHING: ScopeRecords = {};
const noteSlot = slotOfDto(NoteDto);
/** The scope with an earlier note in it. */
const EARLIER: ScopeRecords = {
  [noteSlot]: {
    valueId: `need-renew-action:1/${noteSlot}`,
    slot: noteSlot,
    producer: "need-renew-action",
    value: { text: "earlier" },
    builtFrom: [],
  },
};

describe("needingOutputOf", () => {
  it("nobody when the action gives nothing", async () => {
    const graph = await graphOf("need-none", ({ Start, Finish }) => [
      onStart(Start).toAction(GiveNone).toFinish(Finish),
    ]);
    expect(needingOutputOf(graph, nodeOf(graph, "need-none-action"), EARLIER)).toEqual([]);
  });

  it("a later node that requires it, also behind one that can do without", async () => {
    const graph = await graphOf("need-later", ({ Start, Finish }) => [
      onStart(Start).toAction(Give).toAction(Tell).toAction(Book).toFinish(Finish),
    ]);
    const node = nodeOf(graph, "need-give-action");
    expect(needingOutputOf(graph, node, NOTHING)).toEqual(["need-book-action"]);
    expect(() => {
      assertOutputNotNeeded(graph, node, NOTHING);
    }).toThrow(/need-give-action.*need-book-action/);
  });

  it("an optional reader only when an earlier value would pass for this one", async () => {
    const graph = await graphOf("need-optional", ({ Start, Finish }) => [
      onStart(Start).toAction(Give).toAction(Tell).toFinish(Finish),
    ]);
    const node = nodeOf(graph, "need-give-action");
    expect(needingOutputOf(graph, node, NOTHING)).toEqual([]);
    expect(() => {
      assertOutputNotNeeded(graph, node, NOTHING);
    }).not.toThrow();
    expect(needingOutputOf(graph, node, EARLIER)).toEqual(["need-tell-action"]);
  });

  it("nobody behind a step that writes the value anew", async () => {
    const graph = await graphOf("need-renewed", ({ Start, Finish }) => [
      onStart(Start)
        .toAction(Give)
        .toRouter(Way)
        .onRoute(toAction(Renew).toAction(Book).toFinish(Finish))
        .onRoute(toAction(Tell).toFinish(Finish)),
    ]);
    expect(needingOutputOf(graph, nodeOf(graph, "need-give-action"), NOTHING)).toEqual([]);
  });

  it("the branches chosen by its class", async () => {
    const graph = await graphOf("need-either", ({ Start, Finish }) => [
      onStart(Start)
        .toAction(GiveEither)
        .toOneOf([toAction(Book).toFinish(Finish), toAction(BookOther).toFinish(Finish)]),
    ]);
    expect(needingOutputOf(graph, nodeOf(graph, "need-either-action"), NOTHING)).toEqual([
      "need-book-action",
      "need-book-other-action",
    ]);
  });

  it("the launch over its items", async () => {
    const graph = await graphOf("need-list", ({ Start, Finish }) => [
      onStart(Start)
        .toAction(GiveList)
        .forEachItem(toAction(Book), { takeFirst: 3, maxConcurrency: 1 })
        .join()
        .toFinish(Finish),
    ]);
    expect(needingOutputOf(graph, nodeOf(graph, "need-list-action"), NOTHING)).toContain(
      "need-book-action",
    );
  });

  it("the join of the launch it is a branch of", async () => {
    const graph = await graphOf("need-branch", ({ Start, Finish }) => [
      onStart(Start)
        .inParallel([toAction(Give), toAction(GiveOther)])
        .join()
        .toAction(Tell)
        .toAction(BookOther)
        .toFinish(Finish),
    ]);
    const launch = defined(graph.launches[0]);
    expect(needingOutputOf(graph, nodeOf(graph, "need-give-action"), NOTHING)).toEqual([
      launch.joinNodeId,
    ]);
  });

  it("handles missing graph nodes/edges, error edges, cycles, unrelated writes, multi-field nodes, multiple launches, and sorted order", async () => {
    const graph = await graphOf("need-extra", ({ Start, Finish }) => [
      onStart(Start).toAction(Give).toAction(Book).toFinish(Finish),
    ]);
    expect(
      needingOutputOf(
        graph,
        asFixture<Parameters<typeof needingOutputOf>[1]>({ id: "unknown-node" }),
        NOTHING,
      ),
    ).toEqual([]);

    const noteSlotKey = slotOfDto(NoteDto);
    const otherSlotKey = slotOfDto(OtherNoteDto);
    const actionDecl = { kind: ComponentKind.Action, options: { output: NoteDto } };
    const fakeGraph = asFixture<Graph>({
      branchNodes: new Set(["branch-a"]),
      launches: [
        { joinNodeId: "join-other", launch: { branches: [{ node: "branch-b" }] } },
        { joinNodeId: "join-a", launch: { branches: [{ node: "branch-a" }] } },
      ],
      nodes: new Map([
        ["missing-out", { fields: [] }],
        [
          "reader-z",
          {
            fields: [
              { slot: otherSlotKey, isRequired: true },
              { slot: noteSlotKey, isRequired: true },
            ],
          },
        ],
        ["reader-a", { fields: [{ slot: noteSlotKey, isRequired: true }] }],
        ["reader-via-other", { fields: [{ slot: noteSlotKey, isRequired: true }] }],
        ["reader-via-opt", { fields: [{ slot: noteSlotKey, isRequired: true }] }],
        ["case-only", { fields: [] }],
        ["loop-only", { fields: [] }],
        ["next-only", { fields: [] }],
        ["reader-err", { fields: [{ slot: noteSlotKey, isRequired: true }] }],
        ["blocker", { fields: [] }],
        ["opt-writer", { fields: [] }],
        ["cyc-a", { fields: [] }],
        ["cyc-b", { fields: [] }],
        ["mid", { fields: [] }],
      ]),
      analysis: {
        graph: {
          nodes: new Map([
            ["src", { id: "src", declaration: actionDecl }],
            ["no-edges", { id: "no-edges", declaration: actionDecl }],
            ["branch-a", { id: "branch-a", declaration: actionDecl }],
            [
              "missing-out",
              { id: "missing-out", declaration: { kind: ComponentKind.Action, options: {} } },
            ],
          ]),
          edges: [
            {
              from: "missing-out",
              to: "case-only",
              kind: EdgeKind.Case,
              writes: [],
            },
            {
              from: "src",
              to: "case-only",
              kind: EdgeKind.Case,
              writes: [],
            },
            {
              from: "src",
              to: "loop-only",
              kind: EdgeKind.Next,
              launch: { form: "for-each-item" },
              writes: [],
            },
            {
              from: "src",
              to: "next-only",
              kind: EdgeKind.Next,
              writes: [],
            },
            {
              from: "src",
              to: "reader-z",
              kind: EdgeKind.Next,
              writes: [{ shape: NoteDto }],
            },
            {
              from: "src",
              to: "reader-err",
              kind: EdgeKind.Error,
              writes: [{ shape: NoteDto }],
            },
            {
              from: "src",
              to: "mid",
              kind: EdgeKind.Next,
              writes: [{ shape: NoteDto }, { shape: OtherNoteDto }],
            },
            {
              from: "mid",
              to: "blocker",
              kind: EdgeKind.Next,
              writes: [{ shape: OtherNoteDto }],
            },
            { from: "blocker", to: "reader-via-other", kind: EdgeKind.Next, writes: [] },
            {
              from: "mid",
              to: "opt-writer",
              kind: EdgeKind.Next,
              writes: [{ shape: optional(NoteDto) }],
            },
            { from: "opt-writer", to: "reader-via-opt", kind: EdgeKind.Next, writes: [] },
            { from: "mid", to: "cyc-a", kind: EdgeKind.Next, writes: [] },
            { from: "cyc-a", to: "cyc-b", kind: EdgeKind.Next, writes: [] },
            { from: "cyc-b", to: "cyc-a", kind: EdgeKind.Next, writes: [] },
            { from: "mid", to: "ghost", kind: EdgeKind.Next, writes: [] },
            { from: "ghost", to: "mid", kind: EdgeKind.Next, writes: [] },
            { from: "mid", to: "reader-a", kind: EdgeKind.Next, writes: [] },
          ],
        },
      },
    });
    expect(
      needingOutputOf(
        fakeGraph,
        asFixture<Parameters<typeof needingOutputOf>[1]>({ id: "branch-a" }),
        NOTHING,
      ),
    ).toStrictEqual(["join-a"]);
    expect(
      needingOutputOf(
        fakeGraph,
        asFixture<Parameters<typeof needingOutputOf>[1]>({ id: "missing-out" }),
        NOTHING,
      ),
    ).toStrictEqual([]);
    expect(
      needingOutputOf(
        fakeGraph,
        asFixture<Parameters<typeof needingOutputOf>[1]>({ id: "no-edges" }),
        NOTHING,
      ),
    ).toStrictEqual([]);
    expect(
      needingOutputOf(
        fakeGraph,
        asFixture<Parameters<typeof needingOutputOf>[1]>({ id: "src" }),
        NOTHING,
      ),
    ).toStrictEqual([
      "case-only",
      "loop-only",
      "reader-a",
      "reader-via-opt",
      "reader-via-other",
      "reader-z",
    ]);
  });
});
