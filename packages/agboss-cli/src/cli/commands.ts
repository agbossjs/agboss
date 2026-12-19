/**
 * One option schema per command (#198): the parser, `agboss help <command>`, `<command> --help` and the
 * machine description (`agboss help <command> --json`) are all built from it, and every command carries
 * the documentation an agent needs (#1494: `CommandSpec` requires it).
 */
import { APPLICATION_COMMANDS } from "./application-commands.js";
import type { CommandSpec } from "./command-spec.js";
import { DAY2_COMMANDS } from "./day2-commands.js";
import { EXPLAIN_COMMAND } from "./explain-command.js";
import { SCAFFOLD_COMMANDS } from "./scaffold-commands.js";
import { SKILLS_COMMAND } from "./skills-command.js";
import { START_COMMANDS } from "./start-commands.js";

export { COMMON_OPTIONS, optionsOf, type OptionSpec } from "./options.js";
export type { CommandSpec } from "./command-spec.js";

export const COMMANDS: Readonly<Record<string, CommandSpec>> = {
  ...START_COMMANDS,
  ...APPLICATION_COMMANDS,
  explain: EXPLAIN_COMMAND,
  skills: SKILLS_COMMAND,
  ...SCAFFOLD_COMMANDS,
  ...DAY2_COMMANDS,
};

/** Short names, Angular-style: `agboss c <name>`, `agboss g tool <name>`. */
export const ALIASES: Readonly<Record<string, string>> = { c: "create", g: "generate" };

export const commandName = (given: string): string => ALIASES[given] ?? given;
