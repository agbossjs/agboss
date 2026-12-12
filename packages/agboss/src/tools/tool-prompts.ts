import { preferInsteadText } from "./tool-texts.js";
import type { JsonSchema } from "../dto/schema.js";
import type { AnyTool, ToolPromptLink } from "./types.js";

/**
 * What a tool's declaration adds to what its model reads of it (#1527): each `preferInstead` link a
 * line after its description, each `parameterPrompts` entry after the description of that top-level
 * parameter — the shared input DTO is never cloned or changed. A tool that declares neither is read
 * byte for byte as before.
 */

/** The `preferInstead` lines of a tool, in declaration order. */
export const preferInsteadLinesOf = (links: readonly ToolPromptLink[]): readonly string[] =>
  links.map((link) => preferInsteadText(link.tool, link.when));

/** The tool's description with its `preferInstead` lines after it. */
export function describedToolOf(tool: Pick<AnyTool, "description" | "preferInstead">): string {
  const lines = preferInsteadLinesOf(tool.preferInstead ?? []);
  return lines.length === 0 ? tool.description : [tool.description, "", ...lines].join("\n");
}

/** One parameter's description with the tool's own prompt for it after it. */
const joinedDescription = (current: unknown, extra: string): string =>
  typeof current === "string" && current !== "" ? `${current}\n${extra}` : extra;

/**
 * The input's JSON Schema with each `parameterPrompts` entry laid over its top-level property's
 * `description`; a schema of no such property is returned as it is (`agboss check` refuses the key
 * at assembly, `[tool.unknown-parameter-prompt]`).
 */
export function toolParametersOf(
  tool: Pick<AnyTool, "parameterPrompts">,
  schema: JsonSchema,
): JsonSchema {
  const prompts = Object.entries(tool.parameterPrompts ?? {});
  const properties: unknown = schema.properties;
  if (prompts.length === 0 || typeof properties !== "object" || properties === null) return schema;
  const merged: Record<string, unknown> = { ...(properties as Record<string, unknown>) };
  for (const [key, prompt] of prompts) {
    const property: unknown = merged[key];
    if (typeof property !== "object" || property === null) continue;
    const own = property as Record<string, unknown>;
    merged[key] = { ...own, description: joinedDescription(own.description, prompt) };
  }
  return { ...schema, properties: merged };
}
