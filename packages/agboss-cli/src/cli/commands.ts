/**
 * One option schema per command (#198): the parser, `agboss help <command>`, `<command> --help` and the
 * machine description (`agboss help <command> --json`) are all built from it.
 */
import {
  APPLICATION,
  DRY_RUN,
  flag,
  RAG_INDEX_OPTIONS,
  PROFILE,
  PROFILE_OPTIONS,
  START,
  text,
  THREAD,
  type CommandSpec,
} from "./options.js";

import { CHECK_COMMAND } from "./check-command.js";
import { EXPLAIN_COMMAND } from "./explain-command.js";
import { MIGRATE_COMMAND } from "./migrate-command.js";
import { SKILLS_COMMAND } from "./skills-command.js";

export { COMMON_OPTIONS, optionsOf, type CommandSpec, type OptionSpec } from "./options.js";
import { EVAL_CASE_OPTIONS, EVAL_COMMAND } from "./eval-commands.js";
import { HUB_COMMAND } from "./hub-commands.js";
import { HOLDS_COMMAND } from "./holds-commands.js";
import { SIGNERS_COMMAND } from "./signers-commands.js";

/** Commands that run one workflow of the application: chosen by its start (#268). */
const START_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  chat: {
    summary: "interactive chat with a workflow of the application",
    usage: "agboss chat [--start <name>] [--thread <id>] [--profile <list>] [--application <path>]",
    options: [START, APPLICATION, THREAD, PROFILE],
  },
  run: {
    summary: "one execution of a start, the reply to stdout",
    usage:
      'agboss run [--start <name>] ("<task>" | --input <json> | --input-file <file>) [--thread <id>] [--profile <list>]',
    positionals: "<task…> (a start taking WorkflowStartTextDto)",
    options: [
      START,
      text("input", "<json>", "the start's input as JSON, checked against it field by field"),
      text("input-file", "<file>", "the start's input from a JSON file"),
      APPLICATION,
      THREAD,
      ...PROFILE_OPTIONS,
    ],
  },
  eval: EVAL_COMMAND,
  replay: {
    summary: "re-run a prompt version on recent tasks of a start's workflow",
    usage: "agboss replay [--start <name>] --version <v> [--limit N] [--profile <list>]",
    options: [
      START,
      APPLICATION,
      text("version", "<v>", "the prompt version to replay", { required: true }),
      text("limit", "N", "how many tasks", { default: "100" }),
      ...PROFILE_OPTIONS,
    ],
  },
  golden: {
    summary: "save recent real tasks of a start's workflow as a golden set",
    usage: "agboss golden add [--start <name>] --name <name> [--from-last N] [--profile <list>]",
    positionals: "add",
    options: [
      START,
      APPLICATION,
      text("name", "<name>", "the set: golden/<workflow>/<name>.yaml", { required: true }),
      text("from-last", "N", "how many recent tasks", { default: "20" }),
      ...PROFILE_OPTIONS,
    ],
  },
  compare: {
    summary: "profiles side by side on the same tasks of a start's workflow",
    usage: "agboss compare [--start <name>] --profiles base,<p>… [--golden <name> | --last N]",
    options: [
      START,
      APPLICATION,
      text("profiles", "<list>", "comma-separated; the first is the baseline (base = no profile)", {
        required: true,
      }),
      text("golden", "<name>", "the tasks of a golden set"),
      text("last", "N", "or the last N real tasks", { default: "20" }),
    ],
  },
};

/** Commands over the whole application. */
const APPLICATION_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  describe: {
    summary:
      "every workflow: agents, their tools, knowledge bases and settings (no API key needed)",
    usage: "agboss describe [--profile <list>] [--application <path>] [--json]",
    options: [APPLICATION, PROFILE],
  },
  check: CHECK_COMMAND,
  dev: {
    summary: "watch mode: the types regenerated and the problems printed on every change",
    usage: "agboss dev [--strict] [--profile <list>] [--application <path>]",
    options: [
      APPLICATION,
      flag("strict", "the analyser's warnings are errors, as in agboss check --strict"),
      ...PROFILE_OPTIONS,
    ],
  },
  studio: {
    summary: "LangGraph Studio on every workflow of the application, children inside their parent",
    usage: "agboss studio [--port N] [--profile <list>] [--application <path>]",
    options: [
      APPLICATION,
      text("port", "N", "the port of the local Studio server", { default: "2024" }),
      ...PROFILE_OPTIONS,
    ],
  },
  rag: {
    summary: "build / update the application's knowledge bases",
    usage:
      "agboss rag index [--rag <name>] [--tenant <id>] [--scope <id>] [--profile <list>] [--application <path>]",
    positionals: "index",
    options: RAG_INDEX_OPTIONS,
  },
  executions: {
    summary: "export the application's kept execution records as JSON Lines (masked)",
    usage:
      "agboss executions export (--tenant <id> | --all-tenants) --out <file.jsonl> [--since <date>] [--until <date>] [--include-running] [--profile <list>] [--application <path>]",
    positionals: "export",
    options: [
      APPLICATION,
      text("tenant", "<id>", "the tenant whose records to export"),
      flag("all-tenants", "every tenant's records (instead of --tenant)"),
      text("out", "<file.jsonl>", "where to write them, one record per line", { required: true }),
      text("since", "<date>", "records started at or after this ISO 8601 date or time"),
      text("until", "<date>", "records started before this ISO 8601 date or time"),
      flag(
        "include-running",
        "also the header rows of executions still running (left out by default)",
      ),
      ...PROFILE_OPTIONS,
    ],
  },
  hub: HUB_COMMAND,
  signers: SIGNERS_COMMAND,
  holds: HOLDS_COMMAND,
};

const SCAFFOLD_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  create: {
    summary: "a new project from a short questionnaire (alias c)",
    usage:
      'agboss create <name> [--agents "<name>-agent:role,…"] [--tools "<name>-agent:<name>-tool,…"] [--mcp …] [--rag …] [--yes] [--skip-install]',
    positionals: "<name> (the project: <name>-application, its first workflow <name>-workflow)",
    options: [
      text("agents", "<list>", 'full names and roles: "triage-agent:Sorts requests,…"'),
      text("tools", "<list>", 'tools per agent, full names: "answerer-agent:refund-tool,…"'),
      text("mcp", "<spec>", "none | filesystem:<dir> | command:<cmd>:<tool>"),
      text("rag", "<folder>", "none | a folder of notes to search"),
      flag("yes", "no questions: defaults for anything not given", { short: "y" }),
      flag("skip-install", "do not run npm install"),
      DRY_RUN,
    ],
  },
  generate: {
    summary:
      "add a workflow, agent, router, arbiter, tool, MCP server, knowledge base or OpenAPI tools, wired, or an eval case drafted from a kept execution (alias g)",
    usage:
      "agboss generate <workflow|agent|router|arbiter|tool|mcp|rag|openapi|eval-case> <name> [--workflow <name>] [options]",
    positionals: "<kind> <name> (the full name: billing-agent, refund-tool, policies-rag, …)",
    options: [
      text("workflow", "<name>", "the workflow to add to, by its full name (desk-workflow)"),
      text(
        "agent",
        "<name>",
        "the agent, by its full name, that uses the tool / MCP tool / knowledge base; arbiter: an agent of the launch it judges",
      ),
      text("description", "<text>", "an agent's role, or what a router decides"),
      text("dir", "<folder>", "mcp: a filesystem server over this folder"),
      text("command", "<cmd>", "mcp: a server started with this command (with --tool <name>)"),
      text("tool", "<name>", "mcp: the server's tool"),
      text("folder", "<dir>", "rag: the folder of notes"),
      text(
        "url",
        "<file|url>",
        "openapi: the OpenAPI 3 document — one tool per operation (with --agent)",
      ),
      text("operations", "<ids>", "openapi: only these operations (operationIds, comma-separated)"),
      ...EVAL_CASE_OPTIONS,
      APPLICATION,
      flag(
        "force",
        "regenerate files that exist; the wiring in them (tools, rag, routes, …) is kept and reported, never doubled",
      ),
      flag("reset", "with --force: overwrite files that exist as generated, dropping their wiring"),
      DRY_RUN,
    ],
  },
  migrate: MIGRATE_COMMAND,
  help: {
    summary: "this list, or one command's options",
    usage: "agboss help [<command>] [--json]",
    positionals: "[<command>]",
    options: [],
  },
};

export const COMMANDS: Readonly<Record<string, CommandSpec>> = {
  ...START_COMMANDS,
  ...APPLICATION_COMMANDS,
  explain: EXPLAIN_COMMAND,
  skills: SKILLS_COMMAND,
  ...SCAFFOLD_COMMANDS,
};

/** Short names, Angular-style: `agboss c <name>`, `agboss g tool <name>`. */
export const ALIASES: Readonly<Record<string, string>> = { c: "create", g: "generate" };

export const commandName = (given: string): string => ALIASES[given] ?? given;
