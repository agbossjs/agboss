import { requireApplication } from "../../application/application.js";
import { nameOf } from "../../components/name-of.js";
import type { Class } from "../../components/injection.js";
import { checkWorkflow } from "../../flow/analyse/analyse.js";
import { childWorkflowOf, withChildWorkflows } from "../../flow/analyse/child-workflow.js";
import { reachableFrom } from "../../flow/analyse/flow-graph.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type { EvalSuiteMeta } from "./eval-suite.decorator.js";

/**
 * The nodes a suite runs (#1589), by `name`, sorted: what `scope.nodes` of an intent change is checked against. A suite of one
 * node runs its `target`; a suite of a workflow runs the executable nodes (agents, routers, actions, external tasks and child
 * workflows) reachable from its `start`. A start no workflow of the application opens has none.
 */
const EXECUTABLE: ReadonlySet<ComponentKind> = new Set([
  ComponentKind.Agent,
  ComponentKind.Router,
  ComponentKind.Action,
  ComponentKind.ExternalTask,
  ComponentKind.Workflow,
]);

export function suiteNodesOf(application: Class, meta: EvalSuiteMeta): readonly string[] {
  if (meta.target !== undefined) return [nameOf(meta.target)];
  const { start } = meta;
  if (start === undefined) return [];
  const { options } = requireApplication(application, "suiteNodesOf");
  for (const workflow of withChildWorkflows(options.workflows)) {
    const entry = childWorkflowOf(workflow)?.starts.find((found) => found.component === start);
    if (entry === undefined) continue;
    const graph = checkWorkflow(workflow).analysis?.graph;
    if (graph === undefined) return [];
    return [...reachableFrom([entry.name], graph.edges)]
      .filter((name) => {
        const kind = graph.nodes.get(name)?.declaration.kind;
        return kind !== undefined && EXECUTABLE.has(kind);
      })
      .sort();
  }
  return [];
}
