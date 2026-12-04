import { describe, expect, it } from "vitest";
import { NodeTable } from "../../../src/flow/analyse/nodes.js";
import { Agent } from "../../../src/flow/decorators/agent.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { inline } from "../../../src/index.js";
import {
  DraftKitAgent,
  DraftKitWorkflowFinish,
  KitWorkflowStart,
  SendKitAction,
} from "../fixtures/kit.fixture.js";

/**
 * #1457 (shard `flow-shape`): the table of the nodes of a flow: what it says of a class that is no node, once, naming the
 * node when there is one.
 */

class Plain {
  readonly note = "no decorator";
}

const agentNamed = (name: string) => {
  @Agent({
    name,
    description: "x",
    prompt: inline("Do it."),
    model: "moonshotai/kimi-k2.6",
  })
  class NamedAgent {}
  return NamedAgent;
};

const found = (table: NodeTable) =>
  table.violations.map(({ code, message, nodes }) => ({ code, message, nodes }));

describe("#1457 a class that is no node is reported once, with its reason", () => {
  it("an undefined class says it is a circular import; no node is named", () => {
    const table = new NodeTable();

    expect(table.resolve(undefined, ComponentKind.Agent)).toBeUndefined();
    expect(table.resolve(undefined, ComponentKind.Agent)).toBeUndefined();
    expect(found(table)).toEqual([
      {
        code: "graph.mutual-recursion",
        message:
          "toAgent(…) names a class that is undefined while the flow is built — usually a circular import, as in mutual recursion (A → B → A), which is not supported: a workflow launches itself with toWorkflow(() => ItsOwnClass), and one workflow never launches another that launches it",
        nodes: [],
      },
    ]);
  });

  it("an undecorated class has no decorator; a question is told it is a role", () => {
    const table = new NodeTable();

    expect(table.resolve(Plain, ComponentKind.Agent)).toBeUndefined();
    expect(table.resolve(Plain, ComponentKind.Agent)).toBeUndefined();
    expect(table.resolve(Plain, ComponentKind.ExternalTask)).toBeUndefined();
    expect(found(table)).toEqual([
      {
        code: "graph.not-a-node",
        message:
          "toAgent(Plain): Plain has no @WorkflowStart / @Agent / @Action / @Router / @WorkflowFinish / @Workflow decorator — decorate it",
        nodes: [],
      },
    ]);
  });

  it("a class of another kind is named with what it is, once per kind mentioned", () => {
    const table = new NodeTable();

    expect(table.resolve(DraftKitAgent, ComponentKind.Action)).toBeUndefined();
    expect(table.resolve(DraftKitAgent, ComponentKind.Action)).toBeUndefined();
    expect(table.resolve(DraftKitWorkflowFinish, ComponentKind.Agent)).toBeUndefined();
    expect(table.resolve(SendKitAction, ComponentKind.Router)).toBeUndefined();
    expect(table.resolve(DraftKitAgent, ComponentKind.WorkflowFinish)).toBeUndefined();
    expect(found(table)).toEqual([
      {
        code: "graph.wrong-kind",
        message:
          "toAction(DraftKitAgent): draft-kit-agent is an agent, not an action — use toAgent(DraftKitAgent)",
        nodes: ["draft-kit-agent"],
      },
      {
        code: "graph.wrong-kind",
        message:
          "toAgent(DraftKitWorkflowFinish): draft-kit-workflow-finish is a workflow finish, not an agent — use toFinish(DraftKitWorkflowFinish)",
        nodes: ["draft-kit-workflow-finish"],
      },
      {
        code: "graph.wrong-kind",
        message:
          "toRouter(SendKitAction): send-kit-action is an action, not a router — use toAction(SendKitAction)",
        nodes: ["send-kit-action"],
      },
      {
        code: "graph.wrong-kind",
        message:
          "toFinish(DraftKitAgent): draft-kit-agent is an agent, not a workflow finish — use toAgent(DraftKitAgent)",
        nodes: ["draft-kit-agent"],
      },
    ]);
  });

  it("two classes under one name: the first is the node, the second is reported once", () => {
    const table = new NodeTable();
    const first = agentNamed("clash-1457-agent");
    const second = agentNamed("clash-1457-agent");

    expect(table.resolve(first, ComponentKind.Agent)).toBe("clash-1457-agent");
    expect(table.resolve(second, ComponentKind.Agent)).toBe("clash-1457-agent");
    expect(table.resolve(second, ComponentKind.Agent)).toBe("clash-1457-agent");
    expect(found(table)).toEqual([
      {
        code: "graph.duplicate-node-name",
        message:
          'NamedAgent and NamedAgent are both named "clash-1457-agent" — a name is unique in the application (it keys records and checkpoints); rename one',
        nodes: ["clash-1457-agent"],
      },
    ]);
    expect(table.node("clash-1457-agent" as never).component).toBe(first);
  });
});

describe("#1457 the nodes of the table", () => {
  it("are sorted by name; a node is found by it; a name that is none says so", () => {
    const table = new NodeTable();
    table.resolve(SendKitAction, ComponentKind.Action);
    table.resolve(KitWorkflowStart, ComponentKind.WorkflowStart);
    table.resolve(DraftKitAgent, ComponentKind.Agent);

    expect([...table.nodes.keys()]).toEqual([
      "draft-kit-agent",
      "kit-workflow-start",
      "send-kit-action",
    ]);
    expect(table.node("send-kit-action" as never).kind).toBe(ComponentKind.Action);
    expect(() => table.node("nothing-here" as never)).toThrow("a node named nothing-here is");
  });

  it("the walked workflow's own class is a recursion", () => {
    const table = new NodeTable(DraftKitAgent);
    table.resolve(DraftKitAgent, ComponentKind.Agent);
    table.resolve(SendKitAction, ComponentKind.Action);

    expect(table.node("draft-kit-agent" as never).recursionOf).toBe(DraftKitAgent);
    expect(table.node("send-kit-action" as never)).not.toHaveProperty("recursionOf");
  });
});
