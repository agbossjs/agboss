import { ConfigError } from "../../core/error-families/config-errors.js";

/**
 * The call options a caller binds (#1518): `tool_choice` as `toolConfig`, and a JSON-schema
 * `response_format` as `responseJsonSchema`, in the forms LangChain's `bindTools` and structured output
 * give them.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const config = (
  mode: string,
  allowedFunctionNames?: readonly string[],
): { readonly toolConfig: Record<string, unknown> } => ({
  toolConfig: {
    functionCallingConfig: {
      mode,
      ...(allowedFunctionNames === undefined ? {} : { allowedFunctionNames }),
    },
  },
});

/** The name a `tool_choice` object (`{ type: "function", function: { name } }`) forces. */
function forcedNameOf(choice: unknown): string | undefined {
  if (typeof choice === "string") return undefined;
  if (!isRecord(choice)) return undefined;
  const fn = choice.function;
  if (isRecord(fn) && typeof fn.name === "string") return fn.name;
  return typeof choice.name === "string" ? choice.name : undefined;
}

/** `tool_choice` as Gemini's `toolConfig`: `auto`, `any` / `required`, `none`, or a tool by its name. */
export function toolConfigOf(options: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const choice = options.tool_choice;
  if (choice === undefined || choice === "auto") return {};
  if (choice === "none") return config("NONE");
  if (choice === "any" || choice === "required") return config("ANY");
  const forced = forcedNameOf(choice) ?? (typeof choice === "string" ? choice : undefined);
  if (forced === undefined)
    throw new ConfigError.ModelProvider({ message: "a Gemini call cannot read its tool_choice" });
  return config("ANY", [forced]);
}

/** The schema of an OpenAI-form `response_format` (`{ type: "json_schema", json_schema: { schema } }`). */
function schemaOf(format: Record<string, unknown>): Record<string, unknown> | undefined {
  const holder = format.json_schema;
  const schema = isRecord(holder) ? holder.schema : undefined;
  return isRecord(schema) ? schema : undefined;
}

/** A `response_format` as the generation settings that make the answer JSON, and the schema it follows. */
export function structuredGenerationOf(
  options: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const format = options.response_format;
  if (format === undefined) return {};
  if (!isRecord(format) || (format.type !== "json_schema" && format.type !== "json_object"))
    throw new ConfigError.ModelProvider({
      message: "a Gemini call reads response_format of type json_schema or json_object only",
    });
  const schema = schemaOf(format);
  return {
    responseMimeType: "application/json",
    ...(schema === undefined ? {} : { responseJsonSchema: schema }),
  };
}
