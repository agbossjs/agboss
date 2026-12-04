/** Commands that run one workflow of the application: chosen by its start (#268). */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { EVAL_COMMAND } from "./eval-commands.js";
import { APPLICATION, PROFILE, PROFILE_OPTIONS, START, text, THREAD } from "./options.js";

const KEY_ENV = [
  { name: "OPENROUTER_API_KEY", description: "the key of the model provider the application uses" },
] as const;

export const START_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  chat: {
    category: "Runtime & Operations",
    summary: "interactive chat with a workflow of the application",
    description:
      "A conversation with one start of the application on a terminal: each message is one execution on the same thread, so the workflow's memory carries over. Calls the application's models and spends. Continue a conversation later with --thread.",
    usage: "agboss chat [--start <name>] [--thread <id>] [--profile <list>] [--application <path>]",
    options: [START, APPLICATION, THREAD, PROFILE],
    examples: [{ command: "agboss chat --start support-workflow-start --profile dev" }],
    layer: "runtime",
    cost: "llm",
    network: "online",
    mutates: "writes-state",
    interactive: "tty-required",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    environmentVariables: KEY_ENV,
    seeAlso: ["agboss run", "agboss studio"],
  },
  run: {
    category: "Runtime & Operations",
    summary: "one execution of a start, the reply to stdout",
    description:
      "Runs one execution of a start with a text task or a JSON input checked against the start's input field by field, and prints the reply. Calls the application's models and spends; the cost of the run is printed on stderr.",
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
    examples: [
      { command: 'agboss run "Where is order 7?" --json' },
      { command: 'agboss run --start refund-workflow-start --input \'{"orderId":"7"}\' --json' },
    ],
    layer: "runtime",
    cost: "llm",
    network: "online",
    mutates: "writes-state",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    environmentVariables: KEY_ENV,
    seeAlso: ["agboss chat", "agboss describe"],
  },
  eval: EVAL_COMMAND,
  replay: {
    category: "Testing & Eval",
    summary: "re-run a prompt version on recent tasks of a start's workflow",
    description:
      "Re-runs a prompt version on the recent tasks of a start's workflow from the kept history and prints how the answers differ. Calls the application's models and spends.",
    usage: "agboss replay [--start <name>] --version <v> [--limit N] [--profile <list>]",
    options: [
      START,
      APPLICATION,
      text("version", "<v>", "the prompt version to replay", { required: true }),
      text("limit", "N", "how many tasks", { default: "100" }),
      ...PROFILE_OPTIONS,
    ],
    examples: [{ command: "agboss replay --version 2 --limit 20 --json" }],
    layer: "eval",
    cost: "llm",
    network: "online",
    mutates: "read-only",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    environmentVariables: KEY_ENV,
    seeAlso: ["agboss compare", "agboss eval run"],
  },
  golden: {
    category: "Testing & Eval",
    summary: "save recent real tasks of a start's workflow as a golden set",
    description:
      "Saves the recent real tasks of a start's workflow from the kept history as a golden set, golden/<workflow>/<name>.yaml, for compare to run the profiles on.",
    usage: "agboss golden add [--start <name>] --name <name> [--from-last N] [--profile <list>]",
    positionals: "add",
    options: [
      START,
      APPLICATION,
      text("name", "<name>", "the set: golden/<workflow>/<name>.yaml", { required: true }),
      text("from-last", "N", "how many recent tasks", { default: "20" }),
      ...PROFILE_OPTIONS,
    ],
    examples: [{ command: "agboss golden add --name refunds --from-last 30 --json" }],
    layer: "eval",
    cost: "free",
    network: "optional",
    mutates: "writes-repo",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    seeAlso: ["agboss compare"],
  },
  compare: {
    category: "Testing & Eval",
    summary: "profiles side by side on the same tasks of a start's workflow",
    description:
      "Runs the same tasks (a golden set, or the last N real ones) under each profile and prints the answers, cost and time side by side; the first profile is the baseline. Calls the models of every profile and spends.",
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
    examples: [{ command: "agboss compare --profiles base,cheap --golden refunds --json" }],
    layer: "eval",
    cost: "llm",
    network: "online",
    mutates: "read-only",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language],
    environmentVariables: KEY_ENV,
    seeAlso: ["agboss golden add", "agboss replay"],
  },
};
