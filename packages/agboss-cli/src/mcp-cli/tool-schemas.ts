import type { CommandSpec, LeafCommandSpec } from "../cli/command-spec.js";
import type { OptionSpec } from "../cli/options.js";
import { REMOTE_OPTIONS } from "../cli/operator-option-specs.js";
import { isPaid, refusedOptionsOf } from "./refused-options.js";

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

/**
 * Commands that stay in a `--read-only` server although they can write: `test` records cassettes (a model call,
 * money) only with `--vcr` other than replay, or `--vcr-node`. There they are offered with `replay` only and a
 * call asking for more, or for `--fuzz` / `--chaos`, is refused; everywhere else their labels say what the command can do.
 */
const READ_ONLY_RESTRICTED: ReadonlySet<string> = new Set(["agboss_test"]);

/**
 * The commands that read nothing of the project, so they run in the server's own process, at once. Every other one, one a
 * track adds too, runs in a fresh process: a module loaded once stays what it was, whatever the file says by then.
 */
const IN_SERVER: ReadonlySet<string> = new Set(["explain", "help"]);

/**
 * The options that say where a command goes and who it says it is (#1626): never a tool's argument. A call that could name `--remote` and
 * `--token-env` would send any variable of the server's environment to any host. The remote is the server's start's, not a call's.
 */
export const REMOTE_OPTION_NAMES: ReadonlySet<string> = new Set(
  REMOTE_OPTIONS.map((option) => option.name),
);

/** The only cassette mode a read-only server runs a restricted command in. */
export const READ_ONLY_VCR = "replay";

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
  /** In a `--read-only` server, a command that may only replay (see `READ_ONLY_RESTRICTED`). */
  readonly restricted: boolean;
  /** The options it does not have in a `--read-only` server, and why; none in any other. */
  readonly refused: ReadonlyMap<string, string>;
  /** Whether it runs in the server's process: see `IN_SERVER`. */
  readonly inServer: boolean;
}

function toolNameOf(words: readonly string[]): string {
  return `agboss_${words.join("_").replaceAll("-", "_")}`;
}

/** One option as a JSON Schema property. */
function propertyOf(option: OptionSpec, restricted: boolean): Record<string, unknown> {
  const description =
    option.default === undefined ? option.help : `${option.help} (default: ${option.default})`;
  if (option.type === "boolean") return { type: "boolean", description };
  // a list of choices is the property's enum (JSON leaves out an enum that is undefined)
  const item = {
    type: "string",
    enum: restricted && option.name === "vcr" ? [READ_ONLY_VCR] : option.choices,
  };
  return option.multiple === true
    ? { type: "array", items: item, description }
    : { ...item, description };
}

/** The input schema of a command: its options, `cwd`, and `args` when it takes positionals. */
function inputSchemaOf(
  spec: LeafCommandSpec,
  { restricted, refused }: Pick<ToolEntry, "restricted" | "refused">,
): Pick<ToolEntry["tool"], "inputSchema"> & { readonly names: ReadonlyMap<string, OptionSpec> } {
  const names = new Map(
    spec.options
      .filter((option) => !REMOTE_OPTION_NAMES.has(option.name))
      .map((option) => [option.name, option] as const),
  );
  const properties: Record<string, unknown> = {
    cwd: {
      type: "string",
      description: "the working directory of the call (default: the folder mcp-cli was started in)",
    },
  };
  for (const option of names.values())
    if (!refused.has(option.name)) properties[option.name] = propertyOf(option, restricted);
  if (spec.positionals !== undefined)
    properties.args = {
      type: "array",
      items: { type: "string" },
      description: `positional arguments: ${spec.positionals}. A name or a path inside the server's folder: an absolute path, one that starts with ~ or one with a .. segment is refused`,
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

function entryOf(
  words: readonly string[],
  spec: LeafCommandSpec,
  readOnlyServer: boolean,
): ToolEntry {
  const restricted = readOnlyServer && READ_ONLY_RESTRICTED.has(toolNameOf(words));
  const refused = readOnlyServer
    ? refusedOptionsOf(toolNameOf(words), spec, restricted)
    : new Map<string, string>();
  const title = `agboss ${words.join(" ")}`;
  const readOnly = spec.mutates === "read-only";
  return {
    words,
    spec,
    restricted,
    refused,
    inServer: IN_SERVER.has(words.join(" ")),
    tool: {
      name: toolNameOf(words),
      description: `${spec.summary}. ${spec.description}`,
      inputSchema: inputSchemaOf(spec, { restricted, refused }).inputSchema,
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
function isTool(name: string, spec: LeafCommandSpec): boolean {
  return !LONG_LIVED.has(name) && spec.interactive !== "tty-required" && spec.humanOnly !== true;
}

/**
 * Every tool of the commands: leaves by name (`agboss_check`), subcommands by group and name
 * (`agboss_executions_pending_outbound`); with `readOnly`, only the commands that change nothing and spend nothing.
 */
export function toolEntriesOf(
  commands: Readonly<Record<string, CommandSpec>>,
  { readOnly = false }: { readonly readOnly?: boolean } = {},
): readonly ToolEntry[] {
  const entryFor = (words: readonly string[], spec: LeafCommandSpec): ToolEntry =>
    entryOf(words, spec, readOnly);
  const entries = Object.entries(commands).flatMap(([name, spec]): ToolEntry[] =>
    spec.subcommands === undefined
      ? isTool(name, spec)
        ? [entryFor([name], spec)]
        : []
      : Object.entries(spec.subcommands)
          .filter(([sub, leaf]) => isTool(`${name} ${sub}`, leaf))
          .map(([sub, leaf]) => entryFor([name, sub], leaf)),
  );
  return readOnly
    ? entries.filter(
        ({ tool, spec, restricted }) =>
          restricted || (tool.annotations.readOnlyHint && !isPaid(tool.name, spec)),
      )
    : entries;
}

/** The tools of `commands`, as `tools/list` returns them. */
export function toolSchemasOf(
  commands: Readonly<Record<string, CommandSpec>>,
  options: { readonly readOnly?: boolean } = {},
): readonly McpTool[] {
  return toolEntriesOf(commands, options).map((one) => one.tool);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((one) => typeof one === "string");
}

/** What is wrong with the value of an option, against its spec; nothing when it fits. */
function optionProblem(key: string, option: OptionSpec, value: unknown): string | undefined {
  if (option.type === "boolean")
    return typeof value === "boolean" ? undefined : `${key} is a boolean`;
  if (option.multiple === true)
    return isStrings(value) ? undefined : `${key} is an array of strings`;
  return typeof value === "string" ? undefined : `${key} is a string`;
}

/** What is wrong with `args`, the positionals; nothing when they fit. */
function positionalsProblem(entry: ToolEntry, value: unknown): string | undefined {
  if (entry.spec.positionals === undefined) return "args: the command takes none";
  if (!isStrings(value)) return "args is an array of strings";
  return value.some((one) => one.startsWith("-"))
    ? "args: an argument starting with - is no positional; use the option"
    : undefined;
}

/** What is wrong with one argument of a call; nothing when it fits. */
function argumentProblem(
  entry: ToolEntry,
  names: ReadonlyMap<string, OptionSpec>,
  key: string,
  value: unknown,
): string | undefined {
  if (key === "cwd")
    return typeof value === "string" && value !== "" ? undefined : "cwd is a non-empty string";
  if (key === "args") return positionalsProblem(entry, value);
  const option = names.get(key);
  if (REMOTE_OPTION_NAMES.has(key))
    return `${key}: a call does not say where a command goes; the server's own start does`;
  return option === undefined ? `${key}: no such option` : optionProblem(key, option, value);
}

/** What a tool of a `--read-only` server refuses besides its schema: `refused`, and for a restricted one any cassette mode but replay. */
function refusedProblems(entry: ToolEntry, args: Readonly<Record<string, unknown>>): string[] {
  const refused = [...entry.refused]
    .filter(([name]) => args[name] !== undefined)
    .map(([name, why]) => `${name}: ${why}, and the server is --read-only`);
  return entry.restricted && args.vcr !== undefined && args.vcr !== READ_ONLY_VCR
    ? [...refused, "vcr: only replay is allowed, the server is --read-only"]
    : refused;
}

/** The arguments of a call that do not fit the tool's schema: what is wrong, one line each. */
export function problemsOf(entry: ToolEntry, args: Readonly<Record<string, unknown>>): string[] {
  const { names } = inputSchemaOf(entry.spec, entry);
  const wrong = Object.entries(args).flatMap(
    ([key, value]) => argumentProblem(entry, names, key, value) ?? [],
  );
  const missing = entry.spec.options
    .filter((option) => option.required === true && args[option.name] === undefined)
    .map((option) => `${option.name} is required`);
  return [...wrong, ...refusedProblems(entry, args), ...missing];
}

/** An option as the command line writes it: a boolean bare when true, a list repeated, a value as `--name=value`. */
function optionArgv(option: OptionSpec, value: unknown): string[] {
  if (option.type === "boolean") return value === true ? [`--${option.name}`] : [];
  const values = isStrings(value) ? value : typeof value === "string" ? [value] : [];
  return values.map((one) => `--${option.name}=${one}`);
}

/**
 * The command line of a call, as `runCli` takes it (no shell, so no escaping): the command's words, each option as
 * `--name=value` (a value that starts with `-` stays a value), the positionals after `--`, then `--json --quiet`.
 */
export function argvOf(entry: ToolEntry, args: Readonly<Record<string, unknown>>): string[] {
  // a read-only server never lets a call decide the mode: replay, whatever (or nothing) was asked
  const forced = entry.restricted ? [`--vcr=${READ_ONLY_VCR}`] : [];
  const options = entry.spec.options
    .filter(({ name }) => !REMOTE_OPTION_NAMES.has(name) && !(entry.restricted && name === "vcr"))
    .flatMap((option) => optionArgv(option, args[option.name]));
  const positionals = isStrings(args.args) && args.args.length > 0 ? ["--", ...args.args] : [];
  return [...entry.words, ...options, ...forced, "--json", "--quiet", ...positionals];
}
