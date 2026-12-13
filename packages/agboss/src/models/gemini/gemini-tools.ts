import { compareNames } from "../../llm/canonical-order.js";
import type { ModelProviderToolDefinition } from "../transport/transport.js";

/** A tool as `functionDeclarations` has it: its arguments are a full JSON Schema (`parametersJsonSchema`). */
export interface GeminiFunctionDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parametersJsonSchema: Readonly<Record<string, unknown>>;
}

/** A schema without its `$schema` key, which Gemini does not take. */
const withoutSchemaKey = (schema: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "$schema"));

/** The bound tools as declarations in a canonical order (by name): declaring them in another order changes nothing. */
export function canonicalToolsOf(
  tools: readonly ModelProviderToolDefinition[],
): readonly GeminiFunctionDeclaration[] {
  return [...tools]
    .sort((a, b) => compareNames(a.name, b.name))
    .map(({ name, description, parameters }) => ({
      name,
      description,
      parametersJsonSchema: withoutSchemaKey(parameters),
    }));
}
