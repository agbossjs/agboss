import { shellWordOf } from "./shell-quote.js";

/**
 * The one way to write an `agboss …` command line for a person to paste or an agent to run (#1626). What it names — a build, a
 * job, a thread, a suite — comes from a store, a server or a file, so every value is one quoted shell word, whatever is in
 * it, and one that begins with a dash is never read as an option. `tests/docs/command-lines.test.ts` finds a template string
 * that writes a value into a command line by itself.
 */

/** Text that stands for what the reader fills in, written as it is: `<your key>`. Never a value. */
export interface Blank {
  readonly blank: string;
}

type OptionValue = string | boolean | Blank | readonly string[] | undefined;

/** An id, what the reader fills in, or an option by its name with its value: `true` is the bare flag, `undefined` and `false` leave it out, a list repeats it. */
export type CommandPart = string | Blank | readonly [name: string, value: OptionValue];

/** What the reader fills in, such as `blank("<your key>")`. */
export const blank = (text: string): Blank => ({ blank: text });

/** One option with its value, for a sentence that names it: `--confirm 'tenant:a b'`. */
export const optionOf = (name: string, value: string): string =>
  value.startsWith("-") ? `--${name}=${shellWordOf(value)}` : `--${name} ${shellWordOf(value)}`;

const isList = (value: OptionValue): value is readonly string[] => Array.isArray(value);

function optionText(name: string, value: OptionValue): readonly string[] {
  if (value === undefined || value === false) return [];
  if (value === true) return [`--${name}`];
  if (typeof value === "string") return [optionOf(name, value)];
  return isList(value) ? value.map((one) => optionOf(name, one)) : [`--${name} ${value.blank}`];
}

function partText(part: CommandPart): readonly string[] {
  if (typeof part === "string") return [shellWordOf(part)];
  return "blank" in part ? [part.blank] : optionText(...part);
}

const isDashed = (part: CommandPart): part is string =>
  typeof part === "string" && part.startsWith("-");

/** `agboss <command>` with its parts in order; an id that begins with a dash goes last, after `--`. */
export function commandLineOf(command: string, parts: readonly CommandPart[] = []): string {
  const dashed = parts.filter(isDashed);
  return [
    `agboss ${command}`,
    ...parts.filter((part) => !isDashed(part)).flatMap(partText),
    ...(dashed.length === 0 ? [] : ["--", ...dashed.map(shellWordOf)]),
  ].join(" ");
}
