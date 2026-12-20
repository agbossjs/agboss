import { ConfigError } from "../../core/error-families/config-errors.js";
import { type BindToolsInput, convertToOpenAITool } from "../../langchain-adapter/models.js";
import { compareNames } from "../../llm/canonical-order.js";
import type { WireBlock } from "./bedrock-types.js";

/** How the caller bound its tools: which one the model must call. */
export interface ToolBinding {
  readonly tool_choice?: unknown;
  readonly parallel_tool_calls?: boolean | undefined;
}

/** A tool's schema without `$schema`, which Converse does not read. */
const schemaOf = (parameters: Readonly<Record<string, unknown>> | undefined) =>
  Object.fromEntries(
    Object.entries(parameters ?? { type: "object", properties: {} }).filter(
      ([key]) => key !== "$schema",
    ),
  );

/** The bound tools in the canonical order (by name): declaration order changes nothing on the wire. */
export function wireToolsOf(tools: readonly BindToolsInput[]): readonly WireBlock[] {
  return tools
    .map((tool) => convertToOpenAITool(tool).function)
    .map((definition) => ({
      name: definition.name,
      description: definition.description ?? "",
      inputSchema: { json: schemaOf(definition.parameters) },
    }))
    .sort((a, b) => compareNames(a.name, b.name))
    .map((toolSpec) => ({ toolSpec }));
}

/**
 * The binding's `toolChoice`: `auto` is Converse's default, `any` and a named tool are its own. Converse
 * has no "none": a tool choice that forbids tools is refused, never sent as another.
 */
export function toolChoiceOf(
  binding: ToolBinding,
  provider: string,
): Readonly<Record<string, unknown>> | undefined {
  const choice = binding.tool_choice;
  if (choice === "auto") return undefined;
  if (choice === "none")
    throw new ConfigError.ModelProvider({
      message: `${provider}: Bedrock Converse has no tool choice "none"; leave the tools unbound instead`,
    });
  if (choice === "any" || choice === "required") return { any: {} };
  return typeof choice === "string" ? { tool: { name: choice } } : undefined;
}
