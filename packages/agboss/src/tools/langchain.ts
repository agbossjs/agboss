import type { ToolDefinition } from "@langchain/core/language_models/base";
import { inputJsonSchema } from "../dto/schema.js";
import type { AnyTool, ToolOutput } from "./types.js";
import { toolRefusalText } from "./tool-texts.js";
import { describedToolOf, toolParametersOf } from "./tool-prompts.js";

/** What the model reads back: JSON of the value, a readable error or the tool's refusal. */
export function renderToolResult(result: ToolOutput<unknown>): string {
  if (result.kind === "error") return `Tool error: ${result.message}`;
  if (result.kind === "refused") return toolRefusalText(result.reason);
  return typeof result.value === "string" ? result.value : JSON.stringify(result.value);
}

/**
 * A tool as the model sees it (bound to the agent's chat model): name, description and the JSON
 * Schema of its input — its `preferInstead` links and `parameterPrompts` laid over them (#1527). Running it — validation, timeouts, errors as results — stays in `tool.invoke`.
 */
export function toolDefinitionOf(tool: AnyTool): ToolDefinition {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: describedToolOf(tool),
      parameters: toolParametersOf(tool, inputJsonSchema(tool.input)),
    },
  };
}
