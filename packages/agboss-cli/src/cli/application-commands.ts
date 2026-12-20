/** Commands over the whole application. */
import { CHECK_COMMANDS } from "./check-command.js";
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { GATE_COMMAND } from "./gate-command.js";
import { HOLDOUT_COMMAND } from "./holdout-commands.js";
import { HOLDS_COMMAND } from "./holds-commands.js";
import { DB_COMMAND } from "./db-commands.js";
import { EXECUTIONS_COMMAND } from "./executions-commands.js";
import { DOCTOR_COMMAND, HEALTH_COMMAND } from "./health-commands.js";
import { PAUSES_COMMAND } from "./pauses-commands.js";
import { THREADS_COMMAND } from "./threads-commands.js";
import { STEER_COMMAND } from "./steer.js";
import { FEATURES_COMMAND } from "./features-commands.js";
import { SNAPSHOTS_COMMAND } from "./snapshots-commands.js";
import { ERASE_COMMAND } from "./erase-commands.js";
import { HUB_COMMAND } from "./hub-commands.js";
import { OBSERVABILITY_COMMAND } from "./observability-commands.js";
import { SIGNERS_COMMAND } from "./signers-commands.js";
import {
  APPLICATION,
  flag,
  HEADLESS,
  PROFILE_OPTIONS,
  RAG_INDEX_OPTIONS,
  text,
} from "./options.js";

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
      "Runs the language check (agboss check) in a loop: after every change to the project's files it regenerates .agboss/types.d.ts and prints the problems. Requires a terminal unless --headless is given. Stops on SIGINT.",
    usage:
      "agboss dev [--inspect [--port N]] [--headless] [--profile <list>] [--application <path>]",
    options: [
      APPLICATION,
      HEADLESS,
      flag(
        "inspect",
        "also serve the live timeline inspector on 127.0.0.1 behind a token printed once (opens a port; without it dev opens none)",
      ),
      text("port", "N", "inspect: the inspector's port (default 4318, 0 for a free one)"),
      ...PROFILE_OPTIONS,
    ],
    examples: [
      { command: "agboss dev --application src/desk.application.ts" },
      {
        command: "agboss dev --inspect --port 4318",
        description: "follow the executions' streams live in the browser",
      },
    ],
    layer: "language",
    cost: "free",
    network: "optional",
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
  executions: EXECUTIONS_COMMAND,
  hub: HUB_COMMAND,
  signers: SIGNERS_COMMAND,
  holdout: HOLDOUT_COMMAND,
  holds: HOLDS_COMMAND,
  pauses: PAUSES_COMMAND,
  features: FEATURES_COMMAND,
  health: HEALTH_COMMAND,
  doctor: DOCTOR_COMMAND,
  db: DB_COMMAND,
  threads: THREADS_COMMAND,
  observability: OBSERVABILITY_COMMAND,
  steer: STEER_COMMAND,
  snapshots: SNAPSHOTS_COMMAND,
  erase: ERASE_COMMAND,
};
