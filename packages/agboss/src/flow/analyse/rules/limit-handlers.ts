import { byName } from "../../../core/order.js";
import type { FlowNodeKind, ErrorClass } from "../../ast.js";
import { ComponentKind } from "../../runtime/records.js";
import { LimitError } from "../../../core/error-families/limit-errors.js";
import { violation, type RuleViolation } from "../../../graph/rule-error.js";
import type { ComponentName } from "../../registry.js";
import { EdgeKind, reachableFrom, type FlowEdge } from "../flow-graph.js";
import { launchLabel } from "../join-groups.js";
import type { AnalysisContext } from "./context.js";
import { spendingBehind, tokenLabel } from "./limit-handler-spend.js";

/**
 * No model call after a limit (#263, #272): an `.onError` side path that can catch
 * a `LimitError` — the class, a subclass (`LimitError.Budget`, `LimitError.Visits`,
 * …) or a parent (`AGBossError`, `Error`) — leads only to actions and finishes, no model call past
 * the limit (its actions run whatever the budgets, #634: the reaction to the limit; their spend
 * counts); one that reaches an agent, a router or a child workflow →
 * `[graph.limit-handler-uses-model]`. A child's own limit reaches its parent as
 * `StepError.Child` (S25), so a handler of that class may lead to an agent.
 *
 * Nor may those actions spend through their `deps` (#1455, S7, decision 43): an `@Action` on the
 * side path that reaches, to any depth, an agent, a model router, judge or arbiter, an `@A2AAgent`,
 * a priced `@McpServer`, a model-reranked `@Rag`, `DecisionModel` or `SpendRecorder` is the same
 * `[graph.limit-handler-uses-model]` (the code is kept: it is the one rule of S7). A
 * `@WorkflowFinish` is a pure port with no `deps`, so it has nothing to walk.
 */

/** Whether `first` is `second` or one of its subclasses. */
function extendsClass(first: ErrorClass, second: ErrorClass): boolean {
  for (let current: unknown = first; typeof current === "function";) {
    if (current === second) return true;
    current = Object.getPrototypeOf(current);
  }
  return false;
}

/** Whether a handler of `error` can take a limit: it is a limit's class, subclass or parent. */
export const catchesLimit = (error: ErrorClass): boolean =>
  extendsClass(error, LimitError) || extendsClass(LimitError, error);

const SPENDS_NOTHING: ReadonlySet<FlowNodeKind> = new Set([
  ComponentKind.Action,
  ComponentKind.WorkflowFinish,
]);

/** One side path catching a limit: where it stands, and its first nodes. */
interface LimitHandler {
  readonly site: string;
  readonly node: ComponentName;
  readonly call: string;
  readonly error: ErrorClass;
  readonly entered: readonly ComponentName[];
}

/** An action of a side path and the spending dependency it reaches. */
interface SpendingAction {
  readonly name: ComponentName;
  readonly through: string;
}

/** The actions among `reached` that spend through their `deps`, by name. */
function spendingActionsOf(
  context: AnalysisContext,
  reached: readonly ComponentName[],
): readonly SpendingAction[] {
  return reached
    .flatMap((name): SpendingAction[] => {
      const node = context.graph.nodes.get(name);
      if (node?.kind !== ComponentKind.Action) return [];
      const spending = spendingBehind(node.component);
      return spending === undefined ? [] : [{ name, through: tokenLabel(spending) }];
    })
    .sort((first, second) => byName(first.name, second.name));
}

function handlerViolation(context: AnalysisContext, handler: LimitHandler): RuleViolation[] {
  const { graph } = context;
  const everything = [...reachableFrom(handler.entered, graph.edges)];
  const reached = everything.filter((name) => {
    const kind = graph.nodes.get(name)?.kind;
    return kind !== undefined && !SPENDS_NOTHING.has(kind);
  });
  const spending = spendingActionsOf(context, everything);
  if (reached.length === 0 && spending.length === 0) return [];
  const where = `${handler.site}: .${handler.call}(${handler.error.name}, …) can catch a limit and reaches `;
  const advice =
    "after a limit a side path leads only to actions and finishes (no model call past a limit); catch a narrower class, or end the side path with toAction(…) / toFinish(…)";
  const spends = spending.map(
    ({ name, through }) =>
      `${name} spends through its deps (${through}) — an action after a limit spends nothing`,
  );
  const message =
    reached.length === 0
      ? `${where}${spends.join("; ")}; catch a narrower class, or give the action no dependency that spends`
      : `${where}${reached.sort().join(", ")} — ${advice}${spends.length === 0 ? "" : `; also ${spends.join("; ")}`}`;
  return [
    violation("graph.limit-handler-uses-model", message, [
      handler.node,
      ...reached,
      ...spending.map(({ name }) => name),
    ]),
  ];
}

const targetsOf = (edges: readonly FlowEdge[], match: (edge: FlowEdge) => boolean) =>
  edges.filter(match).map((edge) => edge.to);

function limitHandlers(context: AnalysisContext): readonly LimitHandler[] {
  const { edges } = context.graph;
  const steps = context.walked.errorHandlers.map(({ node, step }) => ({
    site: node,
    node,
    call: "onError",
    error: step.error,
    entered: targetsOf(
      edges,
      (edge) => edge.kind === EdgeKind.Error && edge.from === node && edge.error === step.error,
    ),
  }));
  const joins = context.walked.joinErrorHandlers.map(({ node, launch, handler }) => ({
    site: `the join of ${launchLabel(launch)}`,
    node,
    call: "onError",
    error: handler.error,
    entered: targetsOf(
      edges,
      (edge) =>
        edge.kind === EdgeKind.JoinError && edge.launch === launch && edge.error === handler.error,
    ),
  }));
  return [...steps, ...joins].filter((handler) => catchesLimit(handler.error));
}

export function limitHandlerRules(context: AnalysisContext): readonly RuleViolation[] {
  const found = new Map<string, RuleViolation>();
  for (const handler of limitHandlers(context))
    for (const problem of handlerViolation(context, handler)) found.set(problem.message, problem);
  return [...found.values()];
}
