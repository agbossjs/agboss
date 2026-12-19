import type { CommandSpec, LeafCommandSpec } from "../cli/command-spec.js";
import type { OptionSpec } from "../cli/options.js";

/**
 * The MCP tools of `agboss mcp-cli`, synthesized from `COMMANDS` (#1625): one tool per leaf command or subcommand,
 * its input schema read 1:1 from the command's `OptionSpec`s, so a command a track adds or changes is a tool
 * (or a changed tool) with no line written here. What is left out is what a tool call cannot be: a terminal
 * session, a hardware-key touch (`humanOnly`) or a long-lived server.
 */

/** A command that never returns on its own (a server or a watcher) or needs a terminal: no tool. */
const LONG_LIVED: ReadonlySet<string> = new Set([
  "chat",
  "dev",
  "studio",
  "mcp-cli",
  "eval ui",
  "hub ui",
]);

export interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: {
    readonly title: string;
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly openWorldHint: boolean;
  };
}

/** A tool and what it runs: the command's words (`["executions", "list"]`) and its schema. */
export interface ToolEntry {
  readonly tool: McpTool;
  readonly words: readonly string[];
  readonly spec: LeafCommandSpec;
}

const toolNameOf = (words: readonly string[]): string =>
  `agboss_${words.join("_").replaceAll("-", "_")}`;

/** One option as a JSON Schema property. */
function propertyOf(option: OptionSpec): Record<string, unknown> {
  const description =
    option.default === undefined ? option.help : `${option.help} (default: ${option.default})`;
  if (option.type === "boolean") return { type: "boolean", description };
  const item = {
    type: "string",
    ...(option.choices === undefined ? {} : { enum: option.choices }),
  };
  return option.multiple === true
    ? { type: "array", items: item, description }
    : { ...item, description };
}

/** The input schema of a command: its options, `cwd`, and `args` when it takes positionals. */
function inputSchemaOf(
  spec: LeafCommandSpec,
): Pick<ToolEntry["tool"], "inputSchema"> & { readonly names: ReadonlyMap<string, OptionSpec> } {
  const names = new Map(spec.options.map((option) => [option.name, option] as const));
  const properties: Record<string, unknown> = {
    cwd: {
      type: "string",
      description: "the working directory of the call (default: the folder mcp-cli was started in)",
    },
  };
  for (const option of spec.options) properties[option.name] = propertyOf(option);
  if (spec.positionals !== undefined)
    properties.args = {
      type: "array",
      items: { type: "string" },
      description: `positional arguments: ${spec.positionals}`,
    };
  const required = spec.options.filter((option) => option.required === true).map((o) => o.name);
  return {
    names,
    inputSchema: {
      type: "object",
      properties,
      additionalProperties: false,
      ...(required.length === 0 ? {} : { required }),
    },
  };
}

function entryOf(words: readonly string[], spec: LeafCommandSpec): ToolEntry {
  const title = `agboss ${words.join(" ")}`;
  const readOnly = spec.mutates === "read-only";
  return {
    words,
    spec,
    tool: {
      name: toolNameOf(words),
      description: `${spec.summary}. ${spec.description}`,
      inputSchema: inputSchemaOf(spec).inputSchema,
      annotations: {
        title,
        readOnlyHint: readOnly,
        destructiveHint: !readOnly,
        openWorldHint: spec.network !== "offline" || spec.cost === "llm",
      },
    },
  };
}

/** Whether a command is a tool: it can run from a call, with no terminal and no one to touch a key. */
const isTool = (name: string, spec: LeafCommandSpec): boolean =>
  !LONG_LIVED.has(name) && spec.interactive !== "tty-required" && spec.humanOnly !== true;

/**
 * Every tool of the commands: leaves by name (`agboss_check`), subcommands by group and name
 * (`agboss_executions_pending_outbound`); with `readOnly`, only the commands that change nothing.
 */
export function toolEntriesOf(
  commands: Readonly<Record<string, CommandSpec>>,
  { readOnly = false }: { readonly readOnly?: boolean } = {},
): readonly ToolEntry[] {
  const entries = Object.entries(commands).flatMap(([name, spec]): ToolEntry[] =>
    spec.subcommands === undefined
      ? isTool(name, spec)
        ? [entryOf([name], spec)]
        : []
      : Object.entries(spec.subcommands)
          .filter(([sub, leaf]) => isTool(`${name} ${sub}`, leaf))
          .map(([sub, leaf]) => entryOf([name, sub], leaf)),
  );
  return readOnly ? entries.filter((one) => one.tool.annotations.readOnlyHint) : entries;
}

/** The tools of `commands`, as `tools/list` returns them. */
export const toolSchemasOf = (
  commands: Readonly<Record<string, CommandSpec>>,
  options: { readonly readOnly?: boolean } = {},
): readonly McpTool[] => toolEntriesOf(commands, options).map((one) => one.tool);

/** The arguments of a call that do not fit the tool's schema: what is wrong, one line each. */
export function problemsOf(entry: ToolEntry, args: Readonly<Record<string, unknown>>): string[] {
  const { names } = inputSchemaOf(entry.spec);
  const problems: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (key === "cwd") {
      if (typeof value !== "string" || value === "") problems.push("cwd is a non-empty string");
    } else if (key === "args") {
      if (entry.spec.positionals === undefined) problems.push("args: the command takes none");
      else if (!Array.isArray(value) || value.some((one) => typeof one !== "string"))
        problems.push("args is an array of strings");
      else if ((value as string[]).some((one) => one.startsWith("-")))
        problems.push("args: an argument starting with - is no positional; use the option");
    } else {
      const option = names.get(key);
      if (option === undefined) problems.push(`${key}: no such option`);
      else if (option.type === "boolean" && typeof value !== "boolean")
        problems.push(`${key} is a boolean`);
      else if (option.type === "string" && option.multiple !== true && typeof value !== "string")
        problems.push(`${key} is a string`);
      else if (
        option.multiple === true &&
        (!Array.isArray(value) || value.some((one) => typeof one !== "string"))
      )
        problems.push(`${key} is an array of strings`);
    }
  }
  for (const option of entry.spec.options)
    if (option.required === true && args[option.name] === undefined)
      problems.push(`${option.name} is required`);
  return problems;
}

/**
 * The command line of a call, as `runCli` takes it (no shell, so no escaping): the command's words, each option as
 * `--name=value` (a value that starts with `-` stays a value), the positionals after `--`, then `--json --quiet`.
 */
export function argvOf(entry: ToolEntry, args: Readonly<Record<string, unknown>>): string[] {
  const argv = [...entry.words];
  for (const option of entry.spec.options) {
    const value = args[option.name];
    if (value === undefined) continue;
    if (option.type === "boolean") {
      if (value === true) argv.push(`--${option.name}`);
    } else if (Array.isArray(value))
      for (const one of value as string[]) argv.push(`--${option.name}=${one}`);
    else argv.push(`--${option.name}=${String(value)}`);
  }
  argv.push("--json", "--quiet");
  const positionals = args.args;
  if (Array.isArray(positionals) && positionals.length > 0)
    argv.push("--", ...(positionals as string[]));
  return argv;
}
