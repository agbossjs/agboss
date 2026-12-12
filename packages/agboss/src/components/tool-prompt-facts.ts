import { jsonSchemaOf, type JsonSchema } from "../dto/schema.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { describedToolOf, toolParametersOf, type ToolPromptLink } from "../tools/index.js";
import { componentOf } from "./metadata.js";
import { toolPromptsOf } from "./tool-links.js";

/**
 * What a workflow's tools declare for their models beyond their DTOs (#1527): each tool that has
 * `preferInstead` or `parameterPrompts`, with its links by name and the description and parameters
 * its model reads. One source for `configHash`, the manifest's prompt slots (`<workflow>/tool:<name>`),
 * `agboss describe` and the eval cache: a tool that declares neither is in none of them, so every
 * other workflow keeps its hash.
 */
export interface ToolPromptFacts {
  readonly tool: string;
  readonly preferInstead?: readonly ToolPromptLink[];
  readonly parameterPrompts?: Readonly<Record<string, string>>;
  /** The description its model reads: the tool's, then its `preferInstead` lines. */
  readonly description: string;
  /** The JSON Schema of its input as its model reads it: `parameterPrompts` laid over. */
  readonly parameters: JsonSchema;
}

/** Each tool of the graph's agents that declares links or parameter prompts, by name, once. */
export function toolPromptFactsOf(graph: RuntimeGraph): readonly ToolPromptFacts[] {
  const found = new Map<string, ToolPromptFacts>();
  for (const node of graph.nodes.values()) {
    if (node.declaration.kind !== ComponentKind.Agent) continue;
    for (const cls of node.declaration.options.tools ?? []) {
      const component = componentOf(cls);
      if (component?.kind !== "tool" || found.has(component.meta.name)) continue;
      const { meta } = component;
      const prompts = toolPromptsOf(meta);
      if (prompts.preferInstead === undefined && prompts.parameterPrompts === undefined) continue;
      found.set(meta.name, {
        tool: meta.name,
        ...prompts,
        description: describedToolOf({ description: meta.description, ...prompts }),
        parameters: toolParametersOf(prompts, jsonSchemaOf(meta.input)),
      });
    }
  }
  return [...found.values()].sort((left, right) => left.tool.localeCompare(right.tool));
}
