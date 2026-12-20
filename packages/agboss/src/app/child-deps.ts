import { ComponentKind } from "../flow/runtime/records.js";
import { UnknownToolError } from "./parts.js";
import { workflowInApplication } from "../application/workflow-application.js";
import type { Class } from "../components/injection.js";
import { childrenFirst } from "../flow/analyse/child-workflow.js";
import type { GraphDeps } from "../graph/deps.js";
import type { AssembledWorkflow } from "../workflow.js";
import type { AnyTool } from "../tools/index.js";
import { missingInputValueOf } from "../flow/runtime/missing-input-answer.js";
import type { DtoClass } from "../dto/types.js";

/**
 * The child workflows of a workflow run on its own (#263: eval, replay, Studio): each child is
 * assembled in its application and gets deps of its own on the same infrastructure, so the parent's
 * graph can compile its children; `close()` closes what they opened.
 */

/** The children's deps by class, and how to release them. */
export interface StandaloneChildren {
  readonly childDepsOf: (workflow: Class) => GraphDeps<string> | undefined;
  readonly close: () => Promise<void>;
}

/** What makes one workflow's deps: the same parts for every child. */
export type ChildDepsFactory = (
  bundle: AssembledWorkflow,
  childDepsOf: StandaloneChildren["childDepsOf"],
) => Promise<GraphDeps<string> & { readonly close: () => Promise<void> }>;

/** Every child of `bundle`, each before the workflows that launch it (#336), built with `make`. */
export async function standaloneChildrenOf(
  bundle: AssembledWorkflow,
  make: ChildDepsFactory,
): Promise<StandaloneChildren> {
  const built = new Map<Class, GraphDeps<string> & { readonly close: () => Promise<void> }>();
  const childDepsOf = (workflow: Class): GraphDeps<string> | undefined => built.get(workflow);
  const close = async (): Promise<void> => {
    for (const deps of built.values()) await deps.close();
  };
  try {
    for (const child of childrenFirst([bundle.graph.type]).filter((c) => c !== bundle.graph.type))
      built.set(child, await make(await workflowInApplication(child), childDepsOf));
  } catch (error) {
    await close();
    throw error;
  }
  return { childDepsOf, close };
}

/**
 * A tool of the workflow's tree by name (#263): its own, else one of its children's, at any depth —
 * what a resume validates a decision against when the pause waits inside a child.
 */
export function treeToolsOf(deps: GraphDeps<string>): (name: string) => AnyTool {
  const childrenOf = (of: GraphDeps<string>): readonly GraphDeps<string>[] =>
    [...of.graph.nodes.values()].flatMap((node) => {
      const child =
        node.kind === ComponentKind.Workflow ? of.childDepsOf?.(node.component) : undefined;
      return child === undefined ? [] : [child];
    });
  const find = (of: GraphDeps<string>, name: string, seen: Set<Class>): AnyTool | undefined => {
    if (seen.has(of.graph.type)) return undefined;
    seen.add(of.graph.type);
    try {
      return of.tools(name);
    } catch (error) {
      if (!(error instanceof UnknownToolError)) throw error;
    }
    for (const child of childrenOf(of)) {
      const tool = find(child, name, seen);
      if (tool !== undefined) return tool;
    }
    return undefined;
  };
  return (name) => find(deps, name, new Set()) ?? deps.tools(name);
}

/**
 * The answer DTO of a question role's step in the workflow's tree (#659), by the workflow it waits
 * in and its node: what a resume validates a question's decision against; `undefined` when the tree
 * has no such question.
 */
export function treeQuestionAnswersOf(
  deps: GraphDeps<string>,
): (workflow: string, node: string) => DtoClass | undefined {
  const find = (
    of: GraphDeps<string>,
    at: { readonly workflow: string; readonly node: string },
    seen: Set<Class>,
  ): DtoClass | undefined => {
    if (seen.has(of.graph.type)) return undefined;
    seen.add(of.graph.type);
    const own = of.config.name === at.workflow ? of.graph.nodes.get(at.node) : undefined;
    if (own?.declaration.kind === ComponentKind.ExternalTask) return own.declaration.options.output;
    for (const node of of.graph.nodes.values()) {
      const child =
        node.kind === ComponentKind.Workflow ? of.childDepsOf?.(node.component) : undefined;
      const found = child === undefined ? undefined : find(child, at, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return (workflow, node) => find(deps, { workflow, node }, new Set());
}

/**
 * The validator of a missing input's answer (#1571) in the workflow's tree, by the workflow and node it waits in and
 * the field: the answer is validated as the field's live shape in the running build, never one stored with the pause.
 */
export function treeMissingInputAnswersOf(
  deps: GraphDeps<string>,
): (workflow: string, node: string, field: string) => ((decision: unknown) => unknown) | undefined {
  const find = (
    of: GraphDeps<string>,
    at: { readonly workflow: string; readonly node: string; readonly field: string },
    seen: Set<Class>,
  ): ((decision: unknown) => unknown) | undefined => {
    if (seen.has(of.graph.type)) return undefined;
    seen.add(of.graph.type);
    const own = of.config.name === at.workflow ? of.graph.nodes.get(at.node) : undefined;
    const field = own?.fields.find((one) => one.name === at.field);
    if (field !== undefined) return (decision) => missingInputValueOf(field.shape, decision);
    for (const node of of.graph.nodes.values()) {
      const child =
        node.kind === ComponentKind.Workflow ? of.childDepsOf?.(node.component) : undefined;
      const found = child === undefined ? undefined : find(child, at, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return (workflow, node, field) => find(deps, { workflow, node, field }, new Set());
}
