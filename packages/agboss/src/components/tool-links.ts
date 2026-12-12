import { resolveTarget } from "../flow/target-ref.js";
import { externalTaskOf } from "../channels/discovery.js";
import type { ToolDefinition, ToolPromptLink } from "../tools/index.js";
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
