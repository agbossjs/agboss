import { componentOf } from "../components/metadata.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { SensitiveShapes } from "../pii/sensitive-shapes.js";
import type { AssembledWorkflow } from "../workflow.js";

/**
 * Every DTO a value of the workflow's runs may be — its flow's, its agents' tools' and its contexts' — so an observer sees the fields
 * they mark `sensitive` masked, in a value that is plain JSON too.
 */
export function workflowShapesOf(
  { graph }: Pick<AssembledWorkflow, "graph">,
  contexts: Pick<RuntimeContexts, "tenantContext" | "executionContext">,
): SensitiveShapes {
  const tools = [...graph.nodes.values()].flatMap(({ declaration }) =>
    declaration.kind === ComponentKind.Agent
      ? (declaration.options.tools ??
        // Stryker disable next-line ArrayDeclaration: componentOf("Stryker was here") is undefined and skipped
        [])
      : [],
  );
  const metas = tools.flatMap((tool) => {
    const component = componentOf(tool);
    return component?.kind === "tool" ? [component.meta] : [];
  });
  return new SensitiveShapes({
    dtos: [
      contexts.tenantContext,
      contexts.executionContext,
      ...graph.dtos.values(),
      ...metas.map(({ output }) => output),
    ],
    toolInputs: metas.map(({ name, input }) => [name, input] as const),
  });
}
