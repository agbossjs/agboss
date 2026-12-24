import type { OptionSpec } from "../cli/options.js";
import type { ToolEntry } from "./tool-schemas.js";

/** Whether the value of one argument of an MCP tool call (#1625) fits its option or the command's positionals. */

/** Whether a value is a list of strings. */
export function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((one) => typeof one === "string");
}

/** What is wrong with the value of an option, against its spec; nothing when it fits. */
export function optionProblem(key: string, option: OptionSpec, value: unknown): string | undefined {
  if (option.type === "boolean")
    return typeof value === "boolean" ? undefined : `${key} is a boolean`;
  if (option.multiple === true)
    return isStrings(value) ? undefined : `${key} is an array of strings`;
  return typeof value === "string" ? undefined : `${key} is a string`;
}

/** What is wrong with `args`, the positionals; nothing when they fit. */
export function positionalsProblem(
  entry: Pick<ToolEntry, "spec">,
  value: unknown,
): string | undefined {
  if (entry.spec.positionals === undefined) return "args: the command takes none";
  if (!isStrings(value)) return "args is an array of strings";
  return value.some((one) => one.startsWith("-"))
    ? "args: an argument starting with - is no positional; use the option"
    : undefined;
}
