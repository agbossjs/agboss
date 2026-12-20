import type { Class } from "../../components/injection.js";
import { routesOf, isCodeRouter } from "../../flow/decorators/router.js";
import { declarationOf } from "../../flow/decorators/declaration.js";
import { outputOf, type FlowNode } from "../../flow/analyse/flow-graph.js";
import type { RuntimeGraph, RuntimeNode } from "../../flow/runtime/graph-model.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { replyWith, routeTo } from "../script.js";
import type { ScriptedTurn } from "../turns.js";
import { fuzzedErrorOf } from "./fuzzed-errors.js";
import type { FuzzRng } from "./fuzz-rng.js";
import type { NodeOrder } from "./path-director.js";
import { outputValueOf, type ShapedValue, type ValueOptions } from "./shape-values.js";

/**
 * How a fuzzed path drives the application's nodes at `$0` (#1623): an action's and a code router's
 * method replaced on the instance its container creates, an agent's and a model router's model
 * answered by a script — each by the path's order for the visit. A class in `realComponents` keeps
 * its own code.
 */

/** Where a driven node asks for its order, and what makes its values. */
export interface Driving {
  readonly orderFor: (nodeId: string) => NodeOrder | undefined;
  readonly rng: FuzzRng;
  readonly dto: ValueOptions;
  readonly graphs: readonly RuntimeGraph[];
}

/** The node of `component` in the first graph that holds it (the fuzzed workflow's first). */
function nodeOfClass(graphs: readonly RuntimeGraph[], component: unknown): RuntimeNode | undefined {
  for (const graph of graphs)
    for (const node of graph.nodes.values()) if (node.component === component) return node;
  return undefined;
}

/** The class of a node id in any of the graphs. */
function classOfNode(graphs: readonly RuntimeGraph[], nodeId: string): Class | undefined {
  for (const graph of graphs) {
    const node = graph.nodes.get(nodeId);
    if (node !== undefined) return node.component;
  }
  return undefined;
}

/** The value a node gives under `order` (an order to throw throws). */
function givenBy(
  node: Pick<FlowNode, "component" | "declaration" | "recursionOf">,
  order: NodeOrder,
  driving: Driving,
): ShapedValue {
  if (order.kind === "throw") throw fuzzedErrorOf(order.error);
  const wanted = order.kind === "give" ? { variant: order.variant, items: order.items } : {};
  return outputValueOf(outputOf(node as FlowNode), driving.rng, driving.dto, wanted);
}

const orderOf = (driving: Driving, nodeId: string): NodeOrder =>
  driving.orderFor(nodeId) ?? { kind: "give" };

/** The route a router takes under `order`: its target, else a seeded one of its routes. */
function routeOf(node: RuntimeNode, order: NodeOrder, driving: Driving): Class {
  if (order.kind === "throw") throw fuzzedErrorOf(order.error);
  if (order.kind === "route") {
    const target = classOfNode(driving.graphs, order.target);
    if (target !== undefined) return target;
  }
  const options =
    node.declaration.kind === ComponentKind.Router ? node.declaration.options : undefined;
  if (options === undefined) throw new TypeError(`${node.id} is not a router`);
  return driving.rng.pick(routesOf(options).map((route) => route.target));
}

type Patched = Record<string, unknown>;

/** An undo action of the application (no node of its own): it answers with a value of its output. */
function patchCompensator(instance: Patched, component: Class, driving: Driving): void {
  const declaration = declarationOf(component);
  if (declaration?.kind !== ComponentKind.Action) return;
  instance.execute = () =>
    Promise.resolve(outputValueOf(declaration.options.output, driving.rng, driving.dto).value);
}

/**
 * The container's look at each instance it creates: an action's `execute` and a code router's
 * `route` answer by the path's orders; a class of `real` keeps its own.
 */
export function patchInstance(instance: unknown, driving: Driving, real: ReadonlySet<Class>): void {
  if (typeof instance !== "object" || instance === null) return;
  const component = instance.constructor as Class;
  if (real.has(component)) return;
  const patched = instance as Patched;
  const node = nodeOfClass(driving.graphs, component);
  if (node === undefined) {
    patchCompensator(patched, component, driving);
    return;
  }
  const { declaration } = node;
  if (declaration.kind === ComponentKind.Action)
    patched.execute = () =>
      Promise.resolve(givenBy(node, orderOf(driving, node.id), driving).value);
  if (declaration.kind === ComponentKind.Router && isCodeRouter(declaration.options))
    patched.route = () => routeOf(node, orderOf(driving, node.id), driving);
}

/** An agent's or a model router's answer for one model call. */
export function scriptedTurnOf(node: RuntimeNode, driving: Driving): ScriptedTurn {
  const order = orderOf(driving, node.id);
  if (node.declaration.kind === ComponentKind.Router) return routeTo(routeOf(node, order, driving));
  const given = givenBy(node, order, driving);
  if (given.dto === undefined) return replyWith("a reply the path fuzzer gave (#1623)");
  return given.isList
    ? replyWith(given.dto, given.value as readonly object[])
    : replyWith(given.dto, given.value as object);
}

/** Whether a node's answers come from a model script: an agent, a model router. */
export const isModelNode = (node: RuntimeNode): boolean =>
  node.declaration.kind === ComponentKind.Agent ||
  (node.declaration.kind === ComponentKind.Router && !isCodeRouter(node.declaration.options));
