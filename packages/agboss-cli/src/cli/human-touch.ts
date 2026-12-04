import { usageError, type CliError } from "./errors.js";

/**
 * What an agent in a shell cannot do: touch a hardware key (#1467, #1494). The failure is at once, never a
 * hang on `ssh-keygen` or a prompt: exit 2, `usage.human-touch-required`, `humanActionRequired`, and the
 * exact command to hand to a person at a terminal.
 */
export const humanTouchError = (command: string, next: string): CliError =>
  usageError(
    command,
    "usage.human-touch-required",
    `this project requires a hardware key and nobody can touch one here (humanActionRequired). A person runs: ${next}`,
    {
      humanActionRequired: true,
      nextCommand: next,
      hint: "hand nextCommand to a person at an interactive terminal; it cannot run in this shell",
    },
  );
