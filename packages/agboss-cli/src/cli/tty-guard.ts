import { flagOption, textOption, type CommandContext } from "./context.js";
import { usageError } from "./errors.js";
import { shellWordOf } from "./shell-quote.js";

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
  const skipInstall = flagOption(context.values, "skip-install") ? " --skip-install" : "";
  const dryRun = flagOption(context.values, "dry-run") ? " --dry-run" : "";
  const json = context.json ? " --json" : "";
  throw usageError(
    "create",
    "usage.tty-required",
    "agboss create asks questions on a terminal: pass --yes to take the defaults without one",
    {
      hint: "pass --yes (and optional --agents / --tools / --mcp / --rag flags) for non-interactive project creation",
      nextCommand: `agboss create ${shellWordOf(name)} --yes${skipInstall}${dryRun}${json}`,
    },
  );
}

/** `agboss chat`: interactive terminal REPL only; scripts and agents use `agboss run --json`. */
export function assertChatTty(context: CommandContext): void {
  if (context.io.stdinIsTTY === true && !context.json) return;
  const start = textOption(context.values, "start");
  const startFlag = start === undefined ? "" : ` --start ${shellWordOf(start)}`;
  throw usageError(
    "chat",
    "usage.tty-required",
    `agboss chat is an interactive terminal REPL: use ${RUN_JSON} for a script or an agent`,
    {
      hint: "use agboss run with --json for non-interactive runs (and --thread <id> or --pause <pauseId> across turns)",
      nextCommand: `agboss run${startFlag} "<task>" --json`,
    },
  );
}

/** `dev`, `studio`, `eval ui`, `hub ui`: require a terminal unless `--headless` is passed. */
export function assertServerTty(
  context: CommandContext,
  command: string,
  extraArgs: readonly string[] = [],
): void {
  if (flagOption(context.values, "headless") || context.io.stdinIsTTY === true) return;
  const suffix = extraArgs.map((word) => ` ${shellWordOf(word)}`).join("");
  throw usageError(
    command,
    "usage.tty-required",
    `agboss ${command} runs until interrupted on a terminal: pass --headless to run without a TTY`,
    {
      hint: "pass --headless when running the server in a background process or non-TTY shell",
      nextCommand: `agboss ${command}${suffix} --headless`,
    },
  );
}

/** Whether `agboss run` may prompt in the terminal when an execution pauses. */
export const isInteractiveRun = (context: CommandContext): boolean =>
  context.io.stdinIsTTY === true && !context.json && !flagOption(context.values, "non-interactive");
