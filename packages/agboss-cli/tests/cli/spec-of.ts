import { COMMANDS, type CommandSpec } from "../../src/cli/commands.js";

/** The registered spec of a command: a test that names one that does not exist fails loudly. */
export function specOf(name: string): CommandSpec {
  const spec = COMMANDS[name];
  if (spec === undefined) throw new Error(`no command ${name}`);
  return spec;
}
