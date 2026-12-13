import type { BindToolsInput } from "@langchain/core/language_models/chat_models";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import { compareNames } from "../../llm/canonical-order.js";
import type { WireTool } from "./anthropic-types.js";

/** How the caller bound its tools: which one the model must call, whether it may call several. */
export interface ToolBinding {
  readonly tool_choice?: unknown;
  readonly parallel_tool_calls?: boolean | undefined;
}

/** A tool's schema without `$schema`, which the API does not read. */
const schemaOf = (parameters: Readonly<Record<string, unknown>> | undefined) =>
  Object.fromEntries(
    Object.entries(parameters ?? { type: "object", properties: {} }).filter(
      ([key]) => key !== "$schema",
    ),
  );

/** The bound tools in the canonical order (by name): declaration order changes nothing on the wire. */
export function wireToolsOf(tools: readonly BindToolsInput[]): readonly WireTool[] {
  return tools
    .map((tool) => convertToOpenAITool(tool).function)
    .map((definition) => ({
      name: definition.name,
      description: definition.description ?? "",
      input_schema: schemaOf(definition.parameters),
    }))
    .sort((a, b) => compareNames(a.name, b.name));
}

/** The OpenAI-style choice a binding names, as the API's `tool_choice`. */
function choiceOf(choice: unknown): Readonly<Record<string, unknown>> | undefined {
  if (choice === "auto") return undefined;
  if (choice === "none") return { type: "none" };
  if (choice === "any" || choice === "required") return { type: "any" };
  if (typeof choice === "string") return { type: "tool", name: choice };
  return undefined;
}

/** The request's `tool_choice`: the binding's choice, and `disable_parallel_tool_use` for one call at most. */
export function toolChoiceOf(binding: ToolBinding): Readonly<Record<string, unknown>> | undefined {
  const chosen = choiceOf(binding.tool_choice);
  if (binding.parallel_tool_calls !== false || chosen?.type === "none") return chosen;
  return { type: "auto", ...chosen, disable_parallel_tool_use: true };
}
