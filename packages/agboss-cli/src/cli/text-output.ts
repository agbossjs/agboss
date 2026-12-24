import { inspect } from "node:util";
import { AGBossError, BacktraceMode } from "@agboss/core";
import { COMMANDS } from "./commands.js";
import { oneLine } from "./envelope.js";
import { printable, printableLine } from "./printable.js";

/**
 * The one place where text for a person is made safe (#1626): an id, a name, a hold's reason or an error comes from a user, a
 * store or a control plane, so `say`, `warn` and the error line of every command go through here, and no command has to
 * remember it. `--json` output has its own: `jsonText`.
 */

/** They write a conversation with their own styling (`styleText`), so their lines are written as they are. */
const STYLED: ReadonlySet<string> = new Set(["chat", "run"]);

/** A line of `command`: an operator's command writes one line per call, so a stored line feed is shown and fakes no line. */
export function lineTextOf(command: string, line: string): string {
  if (STYLED.has(command)) return line;
  return COMMANDS[command]?.category === "Runtime & Operations"
    ? printableLine(line)
    : printable(line);
}

/** What stderr says of a failure: one line, whatever the message holds. */
export const errorTextOf = (command: string, message: string): string =>
  `agboss ${printable(command)}: ${printable(oneLine(message))}\n`;

/** `--debug`: a framework error as its report with every frame (#1325c), anything else as `util.inspect` shows it. */
export const debugTextOf = (thrown: unknown): string =>
  `${printable(thrown instanceof AGBossError ? thrown.format({ backtrace: BacktraceMode.Full }) : inspect(thrown))}\n`;
