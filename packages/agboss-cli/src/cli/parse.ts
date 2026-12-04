import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import type { CommandSpec } from "./command-spec.js";
import { optionsOf, type OptionSpec } from "./options.js";
import { closestName } from "./did-you-mean.js";
import { CliError, usageError } from "./errors.js";
import type { OptionValues } from "./context.js";

export interface ParsedCommand {
  readonly values: OptionValues;
  readonly positionals: readonly string[];
}

/** The node:util parser config of a command's schema (its options and the common ones). */
function configOf(spec: CommandSpec): ParseArgsOptionsConfig {
  return Object.fromEntries(
    optionsOf(spec).map((option) => [
      option.name,
      {
        type: option.type,
        ...(option.short === undefined ? {} : { short: option.short }),
        ...(option.multiple === true ? { multiple: true } : {}),
        ...(option.default === undefined ? {} : { default: option.default }),
      },
    ]),
  );
}

const hasCode = (error: unknown): error is Error & { code: string } =>
  error instanceof Error && "code" in error && typeof error.code === "string";

/** node:util's message names the flag in quotes: `Unknown option '--x'`. */
const flagIn = (message: string): string => /'(-[^' ]+)/.exec(message)?.[1] ?? "?";

/** `unknown option --profle — see agboss help check. Did you mean "--profile"?`: the closest of the command's own. */
function unknownOption(command: string, spec: CommandSpec, flag: string) {
  const known = optionsOf(spec).map((option) => `--${option.name}`);
  const closest = closestName(flag, known);
  if (closest === undefined)
    return usageError(command, "usage.unknown-option", `unknown option ${flag}`);
  return new CliError(
    "usage",
    "usage.unknown-option",
    `unknown option ${flag} — see agboss help ${command}. Did you mean "${closest}"?`,
    { hint: `use ${closest}`, details: { closest } },
  );
}

function parseError(command: string, spec: CommandSpec, error: Error & { code: string }) {
  const flag = flagIn(error.message);
  switch (error.code) {
    case "ERR_PARSE_ARGS_UNKNOWN_OPTION":
      return unknownOption(command, spec, flag);
    case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE":
      return usageError(command, "usage.option-value", `option ${flag} needs a value`);
    default:
      return usageError(command, "usage.invalid", error.message.split("\n")[0] ?? "");
  }
}

/**
 * `--name` of an option whose value is optional, followed by nothing or by another flag, becomes
 * `--name=`: the empty value the parser accepts, which the command reads as "the default".
 */
function withOptionalValues(spec: CommandSpec, argv: readonly string[]): string[] {
  const optional = new Set(
    spec.options
      .filter((option) => option.optionalValue === true)
      .map((option) => `--${option.name}`),
  );
  return argv.map((token, at) => {
    const next = argv[at + 1];
    return optional.has(token) && (next === undefined || next.startsWith("-"))
      ? `${token}=`
      : token;
  });
}

/** What node:util gives for an option given more than once. */
const isList = (value: unknown): value is readonly (string | boolean)[] => Array.isArray(value);

/** node:util's strict parse; its errors → usage errors naming the flag. */
function parseStrict(command: string, spec: CommandSpec, argv: readonly string[]): ParsedCommand {
  try {
    const { values, positionals } = parseArgs({
      args: withOptionalValues(spec, argv),
      options: configOf(spec),
      allowPositionals: true,
      strict: true,
    });
    // a `multiple` option is a list; every other is a string or a boolean
    const multiple = new Set(spec.options.filter((o) => o.multiple === true).map((o) => o.name));
    const shaped: Record<string, string | boolean | readonly string[] | undefined> = {};
    for (const [name, value] of Object.entries(values)) {
      if (!isList(value)) shaped[name] = value;
      else if (multiple.has(name))
        shaped[name] = value.filter((one): one is string => typeof one === "string");
    }
    return { values: shaped, positionals };
  } catch (error) {
    if (hasCode(error) && error.code.startsWith("ERR_PARSE_ARGS"))
      throw parseError(command, spec, error);
    throw error;
  }
}

/** `core or full`, `a, b or c`. */
const listOf = (choices: readonly string[]): string =>
  choices.length < 2
    ? choices.join("")
    : `${choices.slice(0, -1).join(", ")} or ${choices.at(-1) ?? ""}`;

/** The usage error of a value outside an option's `choices`, naming the closest. */
function choiceError(
  command: string,
  option: OptionSpec,
  choices: readonly string[],
  value: string,
) {
  const closest = closestName(value, choices);
  return usageError(
    command,
    "usage.option-value",
    `option --${option.name} needs ${listOf(choices)}, got "${value}"${closest === undefined ? "" : ` (did you mean ${closest}?)`}`,
    {
      hint: `use one of: ${choices.join(", ")}`,
      details: {
        option: `--${option.name}`,
        choices,
        ...(closest === undefined ? {} : { closest }),
      },
    },
  );
}

/** The values an option was given (an optional value given with none is the command's default). */
function valuesOf(option: OptionSpec, given: ParsedCommand["values"][string]): readonly string[] {
  if (given === undefined || typeof given === "boolean") return [];
  const all = typeof given === "string" ? [given] : given;
  return all.filter((value) => !(value === "" && option.optionalValue === true));
}

/** A value of an option with `choices` that is not one of them: `usage.option-value`. */
function checkChoices(command: string, spec: CommandSpec, parsed: ParsedCommand): void {
  for (const option of spec.options) {
    const { choices } = option;
    if (choices === undefined) continue;
    for (const value of valuesOf(option, parsed.values[option.name]))
      if (!choices.includes(value)) throw choiceError(command, option, choices, value);
  }
}

/** Parses `argv` (after the command name) against the command's schema; usage errors → exit 2. */
export function parseCommand(
  command: string,
  spec: CommandSpec,
  argv: readonly string[],
): ParsedCommand {
  const parsed = parseStrict(command, spec, argv);
  checkChoices(command, spec, parsed);
  const missing = spec.options.find(
    (option) => option.required === true && parsed.values[option.name] === undefined,
  );
  if (missing !== undefined)
    throw usageError(command, "usage.missing-option", `missing required option --${missing.name}`);
  if (spec.positionals === undefined && parsed.positionals.length > 0)
    throw usageError(
      command,
      "usage.unexpected-argument",
      `unexpected argument "${parsed.positionals[0] ?? ""}"`,
    );
  return parsed;
}

/** `--help` / `-h` anywhere after the command, before parsing (help never fails on other flags). */
export const asksForHelp = (argv: readonly string[]): boolean =>
  argv.includes("--help") || argv.includes("-h");
