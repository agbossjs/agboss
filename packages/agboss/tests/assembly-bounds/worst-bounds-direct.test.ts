/**
 * #1462 — the worst case in time, tokens and rollback, part by part: what one visit of each kind of node weighs, the
 * pauses a workflow can reach, and the parts a report names.
 */
import { describe, expect, it, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { treeBoundsOf, pausesOf, visitBoundOfBundle } from "../../src/describe/worst-bounds.js";
import { EdgeKind, type FlowNode } from "../../src/flow/analyse/flow-graph.js";
import { mostRunning } from "../../src/flow/analyse/most-steps.js";
import { ownBoundsOf, type VisitBound } from "../../src/flow/analyse/worst-bounds.js";
import { Action } from "../../src/flow/decorators/action.js";
import { Agent } from "../../src/flow/decorators/agent.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { secret } from "../../src/environments/secret.js";
import {
  ModelCost,
  ModelProvider,
  OpenAiCompatibleDriver,
  PromptCaching,
  Reasoning,
} from "../../src/models/index.js";
import { ModelKind } from "../../src/models/model-kind.js";
import { callBoundOf } from "../../src/models/call-bound.js";
import { directoryOf } from "../../src/models/workflow-models.js";
import type { ModelUse } from "../../src/models/uses.js";
import { DEFAULT_TOOL_TIMEOUT } from "../../src/tools/index.js";
import { durationLabel } from "../../src/units/duration-label.js";
import { hours, minutes, seconds } from "../../src/units/index.js";
import type { AssembledWorkflow } from "../../src/workflow.js";
import { branch, edge, graphOf, join, named, node } from "../flow/analyse/graph-fixture.js";
import { asFixture } from "../helpers/as-fixture.js";

const uses = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../../src/models/resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/models/resolution.js")>()),
  workflowModelUsesOf: () => uses.list,
}));

@ModelProvider({
  name: "solo-model-provider",
  description: "One provider",
  driver: OpenAiCompatibleDriver({ baseUrl: "http://s.test/v1", apiKey: secret("S_KEY") }),
  timeout: seconds(10),
  maxStreamDuration: minutes(1),
  cost: ModelCost.fromResponse(),
  reasoning: Reasoning.off(),
  promptCaching: PromptCaching.off(),
})
class Solo {}

const useOf = (key: string, provider: string): ModelUse =>
  asFixture<ModelUse>({
    key,
    model: "m",
    purpose: ModelKind.Chat,
    modelProvider: provider,
    settings: { model: "m", maxTokens: 100 },
  });

@Action({
  name: "slow-undo-action",
  description: "Undoes",
  effect: "read-only",
  input: {},
  timeout: seconds(7),
} as never)
class SlowUndo {
  execute(): void {
    /* nothing */
  }
}
@Action({
  name: "plain-undo-action",
  description: "Undoes",
  effect: "read-only",
  input: {},
} as never)
class PlainUndo {
  execute(): void {
    /* nothing */
  }
}
@Agent({ name: "not-an-undo-agent", description: "An agent", prompt: "p", model: "m" } as never)
class NotAnUndo {}
class Undecorated {
  readonly marker = "undecorated";
}

const bundleOf = (parts: {
  agents?: object;
  tools?: object;
  actions?: object;
  nodes?: readonly unknown[];
}): AssembledWorkflow =>
  asFixture<AssembledWorkflow>({
    modelProviders: [Solo],
    config: {
      name: "w-workflow",
      agents: parts.agents ?? {},
      defaults: { tools: parts.tools, actions: parts.actions },
    },
    graph: {
      analysis: {
        graph: { nodes: new Map((parts.nodes ?? []).map((one) => [(one as FlowNode).name, one])) },
      },
    },
  });

const declared = (name: string, kind: ComponentKind, options: object): FlowNode =>
  asFixture<FlowNode>({ name, kind, declaration: { kind, options } });

describe("what one visit of a node can take", () => {
  const call = callBoundOf(
    useOf("agents.writer-agent", "solo-model-provider"),
    directoryOf([Solo]),
  );

  it("weighs an agent by its model calls and tool calls, and says so", () => {
    uses.list = [useOf("agents.writer-agent", "solo-model-provider")];
    const boundOf = visitBoundOfBundle(
      bundleOf({
        agents: { "writer-agent": { maxModelCalls: 3, maxToolCalls: 2 } },
        tools: { maxToolCalls: 9 },
      }),
    );
    expect(boundOf(declared("writer-agent", ComponentKind.Agent, {}))).toStrictEqual({
      time: 3 * (call?.time ?? 0) + 2 * DEFAULT_TOOL_TIMEOUT,
      tokens: 3 * (call?.tokens ?? 0),
      rollback: 0,
      label: `3 model calls (${call?.label ?? ""}) + 2 tool calls × ${durationLabel(DEFAULT_TOOL_TIMEOUT)}`,
    });
    // an agent with no tool limit of its own takes the cascade's
    const inherited = visitBoundOfBundle(
      bundleOf({ agents: { "writer-agent": { maxModelCalls: 1 } }, tools: { maxToolCalls: 9 } }),
    )(declared("writer-agent", ComponentKind.Agent, {}));
    expect(inherited.label).toContain("+ 9 tool calls ×");
  });

  it("says no bound for an agent or a model router whose call has none, and weighs a model router as one call", () => {
    uses.list = [
      useOf("routers.model-router", "solo-model-provider"),
      useOf("agents.lost-agent", "nobody-model-provider"),
      useOf("routers.lost-router", "nobody-model-provider"),
    ];
    const boundOf = visitBoundOfBundle(bundleOf({ agents: { "lost-agent": {} } }));
    const none = { time: 0, tokens: 0, rollback: 0, label: "no bound" };
    expect(boundOf(declared("lost-agent", ComponentKind.Agent, {}))).toStrictEqual(none);
    expect(
      boundOf(declared("lost-router", ComponentKind.Router, { decidedBy: "model" })),
    ).toStrictEqual(none);
    expect(
      boundOf(declared("model-router", ComponentKind.Router, { decidedBy: "model" })),
    ).toStrictEqual({
      time: call?.time,
      tokens: call?.tokens,
      rollback: 0,
      label: `1 model call: ${call?.label ?? ""}`,
    });
  });

  it("weighs a code router by its own timeout, else the cascade's, else nothing", () => {
    uses.list = [];
    const boundOf = visitBoundOfBundle(bundleOf({ actions: { timeout: seconds(5) } }));
    expect(
      boundOf(declared("own", ComponentKind.Router, { decidedBy: "code", timeout: seconds(2) })),
    ).toStrictEqual({
      time: seconds(2),
      tokens: 0,
      rollback: 0,
      label: "timeout 2 s",
    });
    expect(boundOf(declared("inherits", ComponentKind.Router, { decidedBy: "code" })).time).toBe(
      seconds(5),
    );
    expect(
      visitBoundOfBundle(bundleOf({}))(
        declared("bare", ComponentKind.Router, { decidedBy: "code" }),
      ).time,
    ).toBe(0);
  });

  it("weighs an action by its timeout and its undo by the undo action's, the cascade's, or nothing", () => {
    uses.list = [];
    const boundOf = visitBoundOfBundle(bundleOf({ actions: { timeout: seconds(5) } }));
    const rollbackOf = (compensateWith?: Class) =>
      boundOf(declared("a", ComponentKind.Action, { timeout: seconds(1), compensateWith }))
        .rollback;
    expect(rollbackOf()).toBe(0);
    expect(rollbackOf(SlowUndo)).toBe(seconds(7));
    expect(rollbackOf(PlainUndo)).toBe(seconds(5));
    expect(rollbackOf(NotAnUndo)).toBe(0);
    expect(rollbackOf(Undecorated)).toBe(0);
    expect(
      visitBoundOfBundle(bundleOf({}))(
        declared("a", ComponentKind.Action, { compensateWith: PlainUndo }),
      ),
    ).toStrictEqual({
      time: 0,
      tokens: 0,
      rollback: 0,
      label: "timeout 0 ms",
    });
    expect(boundOf(declared("a", ComponentKind.Action, { timeout: seconds(1) }))).toStrictEqual({
      time: seconds(1),
      tokens: 0,
      rollback: 0,
      label: "timeout 1 s",
    });
  });

  it("weighs nothing for a node that does no work, and says so", () => {
    uses.list = [];
    const boundOf = visitBoundOfBundle(bundleOf({}));
    for (const kind of [
      ComponentKind.WorkflowStart,
      ComponentKind.WorkflowFinish,
      ComponentKind.ExternalTask,
    ])
      expect(boundOf(declared("n", kind, {}))).toStrictEqual({
        time: 0,
        tokens: 0,
        rollback: 0,
        label: "no work",
      });
  });
});

describe("the pauses a workflow can reach", () => {
  it("lists each external task with its timeout, and nothing else", () => {
    const bundle = bundleOf({
      nodes: [
        declared("ask-task", ComponentKind.ExternalTask, { target: { timeout: hours(2) } }),
        declared("act", ComponentKind.Action, { target: { timeout: hours(9) } }),
        declared("later-task", ComponentKind.ExternalTask, { target: { timeout: seconds(30) } }),
      ],
    });
    expect(pausesOf(bundle)).toEqual(["ask-task waits up to 2 h", "later-task waits up to 30 s"]);
    expect(pausesOf(bundleOf({}))).toEqual([]);
  });
});

describe("a tree whose child is not known", () => {
  it("has no parts and no token parts", () => {
    const tree = treeBoundsOf(new Map(), {
      start: "s",
      workflow: "nowhere",
      children: [],
    } as never);
    expect(tree.parts).toStrictEqual([]);
    expect(tree.tokenParts).toStrictEqual([]);
    expect(tree.pauses).toStrictEqual([]);
  });
});

describe("the parts a start's bounds name", () => {
  const weight =
    (table: Record<string, readonly [number, number]>) =>
    (one: FlowNode): VisitBound => {
      const [time, tokens] = table[one.name] ?? [0, 0];
      return { time, tokens, rollback: 0, label: `${one.name}!` };
    };
  const start = (name: string) => node(name, ComponentKind.WorkflowStart);
  const agent = (name: string) => node(name, ComponentKind.Agent);
  const finish = (name: string) => node(name, ComponentKind.WorkflowFinish);

  it("lists the nodes that weigh something, by name, whatever order the graph holds them in", () => {
    const graph = graphOf(
      [start("S"), agent("c-agent"), agent("a-agent"), agent("b-agent"), finish("F")],
      [
        edge("S", "c-agent"),
        edge("c-agent", "a-agent"),
        edge("a-agent", "b-agent"),
        edge("b-agent", "F"),
      ],
      ["S"],
    );
    const bounds = ownBoundsOf(
      graph,
      named("S"),
      10,
      weight({ "c-agent": [5, 0], "a-agent": [3, 7], "b-agent": [0, 2] }),
    );
    expect(bounds.parts).toEqual(["a-agent: a-agent!", "c-agent: c-agent!"]);
    expect(bounds.tokenParts).toEqual(["a-agent: a-agent!", "b-agent: b-agent!"]);
  });

  it("names the start itself when it weighs something, and no node the start cannot reach", () => {
    const graph = graphOf(
      [agent("lonely"), agent("apart"), finish("F")],
      [edge("apart", "F")],
      ["lonely"],
    );
    const bounds = ownBoundsOf(
      graph,
      named("lonely"),
      10,
      weight({ lonely: [4, 0], apart: [9, 0] }),
    );
    expect(bounds.parts).toEqual(["lonely: lonely!"]);
    expect(bounds.time).toBe(4);
  });

  it("weighs a launch branch that names no node of the graph as nothing", () => {
    const graph = graphOf(
      [start("S"), agent("A"), finish("F")],
      [edge("S", "A"), join("A", "F", [branch("GHOST", 2, true)])],
      ["S"],
    );
    expect(() => ownBoundsOf(graph, named("S"), 10, weight({ A: [5, 1] }))).not.toThrow();
    expect(ownBoundsOf(graph, named("S"), 10, weight({ A: [5, 1] })).time).toBe(5);
  });
});

describe("the steps a join's branches can take", () => {
  const graph = graphOf([agent("X")], [], ["X"]);
  function agent(name: string): FlowNode {
    return node(name, ComponentKind.Agent);
  }
  const launch = { branches: [{ node: "X", copies: 2, isOptional: false, alwaysRuns: true }] };

  it("counts them for a join and for a join's error side path, and for no other edge, whatever it carries", () => {
    const of = (kind: EdgeKind) => mostRunning(graph, edge("A", "B", kind, { launch }));
    expect(of(EdgeKind.Join)).toBe(2);
    expect(of(EdgeKind.JoinError)).toBe(2);
    expect(of(EdgeKind.Next)).toBe(0);
    expect(of(EdgeKind.Launch)).toBe(0);
  });
});
