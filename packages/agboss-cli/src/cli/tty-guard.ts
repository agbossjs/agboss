import { blank, commandLineOf, type CommandPart } from "./command-line.js";
import { flagOption, textOption, type CommandContext } from "./context.js";
import { usageError } from "./errors.js";

/**
 * #998 PR 2 AC2: headless non-TTY fail-fast guards (`exit 2`, `usage.tty-required`). Interactive
 * questionnaires (`create` without `--yes`), the interactive REPL (`chat` without a TTY or with
 * `--json`), and long-lived interactive servers (`dev`, `studio`, `eval ui`, `hub ui` without a TTY
 * unless `--headless` is given) fail at once instead of hanging or looping on EOF.
 */

const RUN_JSON = 'agboss run "<task>" --json';

/** `agboss create <name>`: requires `--yes` when stdin is not a terminal or `--json` is set. */
export function assertCreateTty(context: CommandContext, name: string, isYes: boolean): void {
  if (isYes || (context.io.stdinIsTTY === true && !context.json)) return;
  throw usageError(
    "create",
    "usage.tty-required",
    "agboss create asks questions on a terminal: without one, a coding agent first asks the person (retention, budgets, personal data, where it runs); --yes takes the defaults for what nobody answered",
    {
      hint: "working for a person: ask them first what the project does, how long data is kept, what a run may cost, which data is personal and where it runs; then pass --yes with --agents / --tools / --mcp / --rag. In CI pass --yes",
      nextCommand: commandLineOf("create", [
        name,
        ["yes", true],
        ["skip-install", flagOption(context.values, "skip-install")],
        ["dry-run", flagOption(context.values, "dry-run")],
        ["json", context.json],
      ]),
    },
  );
}

/** `agboss chat`: interactive terminal REPL only; scripts and agents use `agboss run --json`. */
export function assertChatTty(context: CommandContext): void {
  if (context.io.stdinIsTTY === true && !context.json) return;
  throw usageError(
    "chat",
    "usage.tty-required",
    `agboss chat is an interactive terminal REPL: use ${RUN_JSON} for a script or an agent`,
    {
      hint: "use agboss run with --json for non-interactive runs (and --thread <id> or --pause <pauseId> across turns)",
      nextCommand: commandLineOf("run", [
        ["start", textOption(context.values, "start")],
        blank('"<task>"'),
        ["json", true],
      ]),
    },
  );
}

/** `dev`, `studio`, `eval ui`, `hub ui`: require a terminal unless `--headless` is passed. */
export function assertServerTty(
  context: CommandContext,
  command: string,
  extraArgs: readonly CommandPart[] = [],
): void {
  if (flagOption(context.values, "headless") || context.io.stdinIsTTY === true) return;
  throw usageError(
    command,
    "usage.tty-required",
    `agboss ${command} runs until interrupted on a terminal: pass --headless to run without a TTY`,
    {
      hint: "pass --headless when running the server in a background process or non-TTY shell",
      nextCommand: commandLineOf(command, [...extraArgs, ["headless", true]]),
    },
  );
}

/** Whether `agboss run` may prompt in the terminal when an execution pauses. */
export const isInteractiveRun = (context: CommandContext): boolean =>
  context.io.stdinIsTTY === true && !context.json && !flagOption(context.values, "non-interactive");
