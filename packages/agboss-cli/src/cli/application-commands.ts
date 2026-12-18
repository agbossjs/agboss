/** Commands over the whole application. */
import { CHECK_COMMANDS } from "./check-command.js";
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { GATE_COMMAND } from "./gate-command.js";
import { HOLDOUT_COMMAND } from "./holdout-commands.js";
import { HOLDS_COMMAND } from "./holds-commands.js";
import { STEER_COMMAND } from "./steer.js";
import { SNAPSHOTS_COMMAND } from "./snapshots-commands.js";
import { ERASE_COMMAND } from "./erase-commands.js";
import { HUB_COMMAND } from "./hub-commands.js";
import { OBSERVABILITY_COMMAND } from "./observability-commands.js";
import { SIGNERS_COMMAND } from "./signers-commands.js";
import {
  APPLICATION,
  EPHEMERAL,
  flag,
  HEADLESS,
  PROFILE_OPTIONS,
  RAG_INDEX_OPTIONS,
  text,
} from "./options.js";

/** The execution roles `agboss dev --role` takes: `ExecutionRole`'s values (#1614). */
const ROLES = ["all", "ingress", "api", "worker"] as const;

export const APPLICATION_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  describe: {
    category: "Language & Verification",
    summary:
      "every workflow: agents, their tools, knowledge bases and settings (no API key needed)",
    description:
      "Assembles the application and describes every workflow: its paths, inputs, models, tools, knowledge bases, limits and infrastructure, and the contracts it exports and consumes. Needs no key. The output can be large: --output writes it to a file and prints only where.",
    usage:
      "agboss describe [--output <file>] [--stats <path>] [--profile <list>] [--application <path>] [--json]",
    options: [
      APPLICATION,
      text(
        "output",
        "<file>",
        "write the whole description (JSON) to this file; the command's own output is then its path and size, never the description",
      ),
      text(
        "stats",
        "<path>",
        "beside each start's worst case, its expected p50 / p95 / p99 from a stats file (agboss executions stats, an export, an eval baseline or run)",
      ),
      ...PROFILE_OPTIONS,
    ],
    examples: [
      { command: "agboss describe --json" },
      { command: "agboss describe --stats .agboss/stats.json" },
      {
        command: "agboss describe --output .agboss/describe.json",
        description: "a snapshot for check --against, without flooding the terminal",
      },
    ],
    layer: "language",
    cost: "free",
    network: "offline",
    mutates: "read-only",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss check --against <path>", "agboss hub show <path…>"],
  },
  ...CHECK_COMMANDS,
  gate: GATE_COMMAND,
  dev: {
    category: "Language & Verification",
    summary: "watch mode: the types regenerated and the problems printed on every change",
    description:
      "Runs the language check (agboss check) in a loop: after every change to the project's files it regenerates .agboss/types.d.ts and prints the problems. With --role it also runs an instance of the application with that execution role (all, ingress, api or worker) on the project's stores (.agboss/cli.sqlite for default in-memory applications, unless --ephemeral): agboss dev --role worker claims and runs what agboss run --enqueue queued, and calls the application's models and spends. Requires a terminal unless --headless is given. Stops on SIGINT.",
    usage:
      "agboss dev [--role <all|ingress|api|worker>] [--ephemeral] [--headless] [--profile <list>] [--application <path>]",
    options: [
      APPLICATION,
      HEADLESS,
      EPHEMERAL,
      text("role", "<all|ingress|api|worker>", "also run an instance of the application with this execution role", {
        choices: ROLES,
      }),
      ...PROFILE_OPTIONS,
    ],
    examples: [
      { command: "agboss dev --application src/desk.application.ts" },
      {
        command: "agboss dev --role worker --headless",
        description: "run the worker that claims the roots agboss run --enqueue queued",
      },
    ],
    layer: "language",
    cost: "llm",
    network: "online",
    mutates: "writes-repo",
    interactive: "tty-optional",
    exitCodes: [EXIT.ok, EXIT.usage],
    seeAlso: ["agboss check", "agboss studio"],
  },
  studio: {
    category: "Runtime & Operations",
    summary: "LangGraph Studio on every workflow of the application, children inside their parent",
    description:
      "Starts a local LangGraph server for the application and opens Studio on every workflow's graph. Runs from Studio call the application's models and spend. Requires a terminal unless --headless is given. Stops on SIGTERM.",
    usage: "agboss studio [--port N] [--headless] [--profile <list>] [--application <path>]",
    options: [
      APPLICATION,
      text("port", "N", "the port of the local Studio server", { default: "2024" }),
      HEADLESS,
      ...PROFILE_OPTIONS,
    ],
    examples: [{ command: "agboss studio --port 2024" }],
    layer: "runtime",
    cost: "llm",
    network: "online",
    mutates: "writes-state",
    interactive: "tty-optional",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss dev", "agboss chat"],
  },
  rag: {
    category: "Runtime & Operations",
    summary: "build / update the application's knowledge bases",
    description:
      "Builds or updates the index of the application's knowledge bases from their sources. Calls the embedding model and spends. A knowledge base whose scope is not Shared needs --tenant (and --scope for an Owner or Custom one).",
    usage:
      "agboss rag index [--rag <name>] [--tenant <id>] [--scope <id>] [--profile <list>] [--application <path>]",
    positionals: "index",
    options: RAG_INDEX_OPTIONS,
    examples: [{ command: "agboss rag index --rag policies-rag --json" }],
    layer: "runtime",
    cost: "llm",
    network: "online",
    mutates: "writes-store",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss describe"],
  },
  executions: {
    category: "Runtime & Operations",
    summary:
      "export the application's kept execution records as JSON Lines (masked), or their expected cost and latency",
    description:
      "export writes the kept execution records of a tenant (or of every tenant) to a JSON Lines file, one record per line, masked; the file is the output: the command prints how many records and where, never the records. stats (#1550) reads the Finished root executions' tree summaries and writes the expected p50, p95 and p99 of each start's active time, output tokens and spend (a percentile below 10, 20 and 100 samples is null, never extrapolated), partitioned by build and profile, with no tenant id, no execution id and no value of an execution.",
    usage:
      "agboss executions <export|stats> (--tenant <id> | --all-tenants) [--out <file.jsonl> (export, required)] [--since <date>] [--until <date>] [--include-running] [--window <7d>] [--max-samples <1000>] [--build current|<id>|all] [--output <file>] [--profile <list>] [--application <path>]",
    positionals: "export | stats",
    options: [
      APPLICATION,
      text("tenant", "<id>", "the tenant whose records to export"),
      flag("all-tenants", "every tenant's records (instead of --tenant)"),
      text(
        "out",
        "<file.jsonl>",
        "export: where to write the records, one per line (required for export)",
      ),
      text("window", "<duration>", "stats: how far back the executions ended (default 7d)"),
      text(
        "max-samples",
        "<n>",
        "stats: the latest n finished executions per start (default 1000)",
      ),
      text(
        "build",
        "<current|id|all>",
        "stats: this source's build (default), a build id, or every build (the figures say mixedBuilds)",
      ),
      text("output", "<file>", "stats: write the stats file here (JSON) and print only where"),
      text("since", "<date>", "records started at or after this ISO 8601 date or time"),
      text("until", "<date>", "records started before this ISO 8601 date or time"),
      flag(
        "include-running",
        "also the header rows of executions still running (left out by default)",
      ),
      ...PROFILE_OPTIONS,
    ],
    examples: [
      { command: "agboss executions export --all-tenants --out exports/all.jsonl --json" },
      {
        command:
          "agboss executions export --tenant acme --since 2026-12-01 --out exports/acme.jsonl",
      },
      {
        command: "agboss executions stats --all-tenants --output .agboss/stats.json",
        description: "the expected p50 / p95 / p99 of each start, for check --stats",
      },
    ],
    layer: "operations",
    cost: "free",
    network: "optional",
    mutates: "writes-repo",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss eval mine-traces", "agboss hub show <path…>", "agboss check --stats <path>"],
  },
  hub: HUB_COMMAND,
  signers: SIGNERS_COMMAND,
  holdout: HOLDOUT_COMMAND,
  holds: HOLDS_COMMAND,
  observability: OBSERVABILITY_COMMAND,
  steer: STEER_COMMAND,
  snapshots: SNAPSHOTS_COMMAND,
  erase: ERASE_COMMAND,
};
