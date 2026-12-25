import { byName } from "../core/order.js";
import { resolveTarget } from "../flow/target-ref.js";
import { externalTaskOf } from "../channels/discovery.js";
import {
  describedToolOf,
  toolParametersOf,
  type ToolDefinition,
  type ToolPromptLink,
} from "../tools/index.js";
import { jsonSchemaOf, type JsonSchema } from "../dto/schema.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { targetNameOf } from "../channels/pause-targets.js";
import type { AgentToolClass, PreferredToolLink } from "./decorators.js";
import type { Class } from "./injection.js";
import { componentOf, type ToolMeta } from "./metadata.js";

/**
 * A tool's `preferInstead` and `parameterPrompts` (#1527) as its model reads them: each link's
 * sibling by the name its model sees — a `@Tool`'s `name`, an `@ExternalTask`'s — read at assembly,
 * so a thunk (`() => ReadFileTool`) is called once every module has run.
 */

/** The class a link names, its thunk read. */
export const linkedToolOf = (link: PreferredToolLink): AgentToolClass =>
  resolveTarget(link.tool as Class) as AgentToolClass;

/** The name a model sees for a tool class: a `@Tool`'s, else an external task's; none for any other class. */
export function modelToolNameOf(cls: Class): string | undefined {
  const component = componentOf(cls);
  if (component?.kind === "tool") return component.meta.name;
  return externalTaskOf(cls)?.name;
}

/** What `defineTool` takes of a tool's declaration beyond its name, DTOs and run: only what it declares. */
export const declaredToolPartsOf = (meta: ToolMeta): DeclaredToolParts => ({
  ...(meta.approval === undefined ? {} : { approval: targetNameOf(meta.approval) }),
  ...(meta.timeout === undefined ? {} : { timeout: meta.timeout }),
  ...(meta.maxResultSize === undefined ? {} : { maxResultSize: meta.maxResultSize }),
  ...toolPromptsOf(meta),
});

/** The optional parts of a tool's definition its declaration gives. */
type DeclaredToolParts = Pick<
  ToolDefinition<string, unknown, unknown>,
  "approval" | "timeout" | "maxResultSize" | "preferInstead" | "parameterPrompts"
>;

/** A tool's links and parameter prompts as `defineTool` takes them; only what it declares. */
export function toolPromptsOf(meta: Pick<ToolMeta, "preferInstead" | "parameterPrompts">): {
  preferInstead?: readonly ToolPromptLink[];
  parameterPrompts?: Readonly<Record<string, string>>;
} {
  const links = (meta.preferInstead ?? []).map((link) => {
    const cls = linkedToolOf(link);
    return { tool: modelToolNameOf(cls) ?? (cls.name || "(anonymous class)"), when: link.when };
  });
  const prompts = Object.entries(meta.parameterPrompts ?? {}).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return {
    ...(links.length === 0 ? {} : { preferInstead: links }),
    ...(prompts.length === 0 ? {} : { parameterPrompts: Object.fromEntries(prompts) }),
  };
}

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
  return [...found.values()].sort((left, right) => byName(left.tool, right.tool));
}
