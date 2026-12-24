/** The options commands are built from (#198); `commands.ts` lists the commands. */
import type { CommandSpec } from "./command-spec.js";

export interface OptionSpec {
  /** The long flag without dashes: `start` → `--start`. */
  readonly name: string;
  readonly type: "string" | "boolean";
  /** How the value reads in help: `<path>`, `N`. */
  readonly value?: string;
  readonly short?: string;
  readonly help: string;
  readonly required?: boolean;
  readonly default?: string;
  /** `--name [<value>]` (#864 `--save-baseline`): given with no value it holds the empty text, the command's default. */
  readonly optionalValue?: boolean;
  /** The values a string option takes; another is a usage error that names the closest (`usage.option-value`). */
  readonly choices?: readonly string[];
  /** A string option that may be given more than once (`--against a.json --against dir/`): its value is the list, in order. */
  readonly multiple?: boolean;
  /** The file its value names is written: a `--read-only` MCP server has no such option, whatever the command's `mutates`. */
  readonly writes?: true;
}

export const APPLICATION: OptionSpec = {
  name: "application",
  type: "string",
  value: "<path>",
  help: 'the module exporting the @Application (default: "agboss": { "application" } in package.json)',
};
export const START: OptionSpec = {
  name: "start",
  type: "string",
  value: "<name>",
  help: "the workflow start, by its full name (screening-workflow-start); optional with one start",
};
export const PROFILE: OptionSpec = {
  name: "profile",
  type: "string",
  value: "<list>",
  help: "the profiles of src/config/<name>.config.ts|yaml, layered over base: one name, or a,b / a+b (left to right; default dev)",
};
export const THREAD: OptionSpec = {
  name: "thread",
  type: "string",
  value: "<id>",
  help: "continue a conversation",
};
/** What `agboss deploy` cannot read from the source (#1617): the HTTP runtime's options are the host's own code. */
export const DRAIN_TIMEOUT: OptionSpec = {
  name: "drain-timeout",
  type: "string",
  value: "<seconds>",
  help: "the drainTimeout the host gives serveAppHttp, in whole seconds rounded up, when it is not the default (10)",
};
/** Which workloads of a folder `agboss deploy check` holds to the rules. */
export const WORKLOAD: OptionSpec = {
  name: "workload",
  type: "string",
  value: "<list>",
  help: "the application's workloads by name (orders or prod/orders), comma separated, when the manifests hold others too and no agboss.dev/ label or --role tells them apart",
};
/** The one that chooses what an application runs on: its profiles. */
export const PROFILE_OPTIONS: readonly OptionSpec[] = [PROFILE];
export const DRY_RUN: OptionSpec = {
  name: "dry-run",
  type: "boolean",
  help: "show what would be written, write nothing",
};

/** Long-lived local server or watcher (`dev`, `studio`, `eval ui`, `hub ui`) run without a terminal (#998). */
export const HEADLESS: OptionSpec = {
  name: "headless",
  type: "boolean",
  help: "run without an interactive terminal until SIGINT or SIGTERM",
};

/** Keep default in-memory stores in memory instead of persisting to `.agboss/cli.sqlite` (#998). */
export const EPHEMERAL: OptionSpec = {
  name: "ephemeral",
  type: "boolean",
  help: "keep default in-memory stores in memory for this run instead of persisting to .agboss/cli.sqlite",
};

/** `agboss rag index --tenant <id>`: the tenant a non-shared knowledge base is built for. */
export const INDEX_TENANT: OptionSpec = {
  name: "tenant",
  type: "string",
  value: "<id>",
  help: "the tenant to build for — required for a knowledge base whose @Rag declares a scope other than Shared (rag.tenant-required): an owner id or a custom key is unique within a tenant only",
};

/** `agboss rag index --scope <id>`: whose passages to build — required only for a knowledge base whose scope is not Shared. */
export const INDEX_SCOPE: OptionSpec = {
  name: "scope",
  type: "string",
  value: "<id>",
  help: "the owner's or custom scope's id within the tenant — required for an Owner or Custom knowledge base (rag.scope-required); a Tenant one is the tenant's own, a Shared one has none",
};

/** A string option: `--<name> <value>`. */
export const text = (
  name: string,
  value: string,
  help: string,
  extra: Partial<OptionSpec> = {},
): OptionSpec => ({ name, type: "string", value, help, ...extra });

/** A boolean option: `--<name>`. */
export const flag = (name: string, help: string, extra: Partial<OptionSpec> = {}): OptionSpec => ({
  name,
  type: "boolean",
  help,
  ...extra,
});

/** Options every command takes. */
export const COMMON_OPTIONS: readonly OptionSpec[] = [
  flag("json", "machine output: one JSON envelope on stdout, nothing else"),
  flag(
    "quiet",
    "no progress or diagnostic lines on stderr: only the result, and an error if there is one",
  ),
  flag("debug", "print stack traces of errors"),
  flag("help", "this help (with --json: a machine description)", { short: "h" }),
];

/** The command's own options and the common ones, as the parser and help see them. */
export const optionsOf = (spec: CommandSpec): readonly OptionSpec[] => [
  ...spec.options,
  ...COMMON_OPTIONS,
];

/** `agboss rag index`'s options. */
export const RAG_INDEX_OPTIONS: readonly OptionSpec[] = [
  APPLICATION,
  text("rag", "<name>", "only this knowledge base"),
  INDEX_TENANT,
  INDEX_SCOPE,
  PROFILE,
];

/** Context and thread-owner options shared by `agboss run` and `agboss chat` (#998). */
export const RUN_CONTEXT_OPTIONS: readonly OptionSpec[] = [
  text("tenant", "<id|json>", "the tenant id, or a JSON object of TenantContext fields"),
  text("execution", "<json>", "a JSON object of declared ExecutionContext fields"),
  text("owner", "<ownerId>", "the thread owner id (binds new threads and checks existing ones)"),
  EPHEMERAL,
];
