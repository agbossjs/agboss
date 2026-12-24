import type { Class } from "../../components/injection.js";
import { ModelImageRedactor } from "../../files/file-redactor.js";
import { ModelFileTranscriber } from "../../files/file-transcriber.js";
import { routesOf } from "../../flow/decorators/router.js";
import { declarationOf, type RouterDeclaration } from "../../flow/decorators/declaration.js";
import { outputOf, type FlowNode } from "../../flow/analyse/flow-graph.js";
import {
  isCodeRouterNode,
  type RuntimeGraph,
  type RuntimeNode,
} from "../../flow/runtime/graph-model.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import { replyWith, routeTo } from "../script.js";
import type { ScriptedTurn } from "../turns.js";
import { pickedAnswerOf } from "./answer-files.js";
import { fuzzedErrorOf } from "./fuzzed-errors.js";
import type { FuzzRng } from "./fuzz-rng.js";
import type { GiveOrder, NodeOrder } from "./path-director.js";
import { outputValueOf, type ShapedValue, type ValueOptions } from "./shape-values.js";
import { defined } from "../defined.js";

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
  /** The agents whose answer names a file by its number. */
  readonly picking: ReadonlySet<string>;
}

/** The node of `component` in the first graph that holds it (the fuzzed workflow's first). */
function nodeOfClass(graphs: readonly RuntimeGraph[], component: unknown): RuntimeNode | undefined {
  for (const graph of graphs)
    for (const node of graph.nodes.values()) if (node.component === component) return node;
  return undefined;
}

/** The value a node gives under `order` (an order to throw throws). */
function givenBy(
  node: Pick<FlowNode, "component" | "declaration" | "recursionOf">,
  order: NodeOrder | undefined,
  driving: Driving,
): ShapedValue {
  if (order?.kind === "throw") throw fuzzedErrorOf(order.error);
  // a route is ordered of a router only, which `routeOf` answers; no order: any value
  return outputValueOf(
    outputOf(node as FlowNode),
    driving.rng,
    driving.dto,
    order as GiveOrder | undefined,
  );
}

/** The route a router takes under `order`: its target, else a seeded one of its routes. */
function routeOf(node: RuntimeNode, order: NodeOrder | undefined, driving: Driving): Class {
  if (order?.kind === "throw") throw fuzzedErrorOf(order.error);
  // a route order names a node of the fuzzed graph, the first
  if (order?.kind === "route")
    return defined(defined(driving.graphs[0]).nodes.get(order.target)).component;
  const options = (node.declaration as RouterDeclaration).options;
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

/** The built-in readers of a file, which ask a model: they answer with none, since a generated file has nothing in it. */
export function patchFileModels(instance: unknown): void {
  const patched = instance as Patched;
  if (instance instanceof ModelImageRedactor)
    // the copy of a generated file: there is nothing personal in it, and no image to decode
    patched.redactWith = (_binding: unknown, _agent: unknown, file: unknown) =>
      Promise.resolve({ file, found: [] });
  if (instance instanceof ModelFileTranscriber)
    patched.transcribeWith = () =>
      Promise.resolve({ text: "a transcription the path fuzzer gave" });
}

/**
 * The container's look at each instance it creates: an action's `execute` and a code router's
 * `route` answer by the path's orders; a class of `real` keeps its own.
 */
export function patchInstance(instance: unknown, driving: Driving, real: ReadonlySet<Class>): void {
  const component = (instance as object).constructor as Class;
  if (real.has(component)) return;
  patchFileModels(instance);
  const patched = instance as Patched;
  const node = nodeOfClass(driving.graphs, component);
  if (node === undefined) {
    patchCompensator(patched, component, driving);
    return;
  }
  // a node the container creates is a code router or an action
  if (isCodeRouterNode(node))
    patched.route = () => routeOf(node, driving.orderFor(node.id), driving);
  else
    patched.execute = () =>
      Promise.resolve(givenBy(node, driving.orderFor(node.id), driving).value);
}

/** An agent's or a model router's answer for one model call, `request`. */
export function scriptedTurnOf(
  node: RuntimeNode,
  driving: Driving,
  request: unknown,
): ScriptedTurn {
  const order = driving.orderFor(node.id);
  if (node.declaration.kind === ComponentKind.Router) return routeTo(routeOf(node, order, driving));
  const { dto, value, isList } = givenBy(node, order, driving);
  if (dto === undefined) return replyWith("a reply the path fuzzer gave (#1623)");
  const answerOf = (one: object): object =>
    driving.picking.has(node.id) ? pickedAnswerOf(dto, one, request) : one;
  return isList
    ? replyWith(dto, (value as readonly object[]).map(answerOf))
    : replyWith(dto, answerOf(value as object));
}

/** Whether a node's answers come from a model script: an agent, a model router. */
export const isModelNode = (node: RuntimeNode): boolean =>
  node.declaration.kind === ComponentKind.Agent ||
  (node.declaration.kind === ComponentKind.Router && !isCodeRouterNode(node));
