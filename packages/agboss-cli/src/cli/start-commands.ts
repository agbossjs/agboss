/** Commands that run one workflow of the application: chosen by its start (#268, #998). */
import type { CommandSpec } from "./command-spec.js";
import { EXIT } from "./command-spec.js";
import { EVAL_COMMAND } from "./eval-commands.js";
import {
  APPLICATION,
  flag,
  PROFILE,
  PROFILE_OPTIONS,
  RUN_CONTEXT_OPTIONS,
  START,
  text,
  THREAD,
} from "./options.js";

const KEY_ENV = [
  { name: "OPENROUTER_API_KEY", description: "the key of the model provider the application uses" },
] as const;

export const START_COMMANDS: Readonly<Record<string, CommandSpec>> = {
  chat: {
    category: "Runtime & Operations",
    summary: "interactive chat with a workflow of the application",
    description:
      "A conversation with one start of the application on a terminal: each message is one execution on the same thread, so the workflow's memory carries over. Calls the application's models and spends. When the application uses default in-memory stores, threads and pending pauses persist in .agboss/cli.sqlite unless --ephemeral is given. Continue a conversation later with --thread, and pass --tenant, --execution or --owner when the application uses them. Requires a terminal (refuses non-TTY shells and --json with usage.tty-required; scripts and agents use agboss run).",
    usage:
      "agboss chat [--start <name>] [--thread <id>] [--tenant <id|json>] [--execution <json>] [--owner <ownerId>] [--ephemeral] [--profile <list>] [--application <path>]",
    options: [START, APPLICATION, THREAD, ...RUN_CONTEXT_OPTIONS, PROFILE],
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
    summary: "one execution of a start (or --pause resume), the reply to stdout",
    description:
      "Runs one execution of a start with a text task or a JSON input checked against the start's input field by field, or resumes a pending pause directly with --pause and --decision or --reply (plus --answered-by for channel pauses or --owner for owned threads). When the application uses default in-memory stores, threads and pending pauses persist across invocations in .agboss/cli.sqlite unless --ephemeral is given. Without a terminal, under --json, or with --non-interactive, a pausing workflow exits 0 at once with a structured paused result and its pending pause ids instead of prompting. With --enqueue the run is not made here: the root is queued (an ingress instance of the application) and the command exits 0 at once with its executionId, threadId and status queued; a worker (agboss dev with the worker role, or any instance of the application with the role worker or all on the same stores) claims and runs it. Calls the application's models and spends; the cost of the run is printed on stderr.",
    usage:
      'agboss run [--start <name>] ("<task>" | --input <json> | --input-file <file>) [--thread <id>] [--tenant <id|json>] [--execution <json>] [--owner <ownerId>] [--non-interactive] [--enqueue] [--ephemeral] [--profile <list>] [--application <path>] | agboss run --pause <pauseId> (--decision <json> | --reply <text>) [--tenant <id|json>] [--execution <json>] [--answered-by <actor> | --owner <ownerId>] [--non-interactive] [--ephemeral] [--profile <list>] [--application <path>]',
    positionals: "<task…> (a start taking WorkflowStartTextDto)",
    options: [
      START,
      text("input", "<json>", "the start's input as JSON, checked against it field by field"),
      text("input-file", "<file>", "the start's input from a JSON file"),
      text("pause", "<pauseId>", "resume a pending pause by id instead of starting a new run"),
      text("decision", "<json>", "with --pause: the typed decision DTO as JSON"),
      text(
        "reply",
        "<text>",
        "with --pause: a free-text reply for the pause target's @ChannelInterpreter",
      ),
      text(
        "answered-by",
        "<actor>",
        'with --pause on a Delegate channel pause: actor id or {"id":"…","orgId":"…"} JSON',
      ),
      flag(
        "non-interactive",
        "never prompt in the terminal when a workflow pauses; exit 0 with the paused result",
      ),
      flag(
        "enqueue",
        "queue the run for a worker (agboss dev --role worker) and exit at once with its executionId, threadId and status queued; runs nothing here",
      ),
      APPLICATION,
      THREAD,
      ...RUN_CONTEXT_OPTIONS,
      ...PROFILE_OPTIONS,
    ],
    examples: [
      { command: 'agboss run "Where is order 7?" --json' },
      { command: 'agboss run --start refund-workflow-start --input \'{"orderId":"7"}\' --json' },
      {
        command: 'agboss run --enqueue --input \'{"query":"hello"}\' --json',
        description: "queue a run for a worker and return at once",
      },
      {
        command: "agboss run --pause pause-1 --decision '{\"approved\":true}' --json",
        description: "resume a paused execution across CLI invocations",
      },
    ],
    layer: "runtime",
    cost: "llm",
    network: "online",
    mutates: "writes-state",
    interactive: "headless",
    exitCodes: [EXIT.ok, EXIT.usage, EXIT.language, EXIT.conflict],
    environmentVariables: KEY_ENV,
    seeAlso: ["agboss chat", "agboss describe", "agboss holds"],
  },
  eval: EVAL_COMMAND,
};
