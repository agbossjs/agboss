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
};
