/**
 * #1626: no command declares an option that none of its code names (`agboss executions stats --since` was one). The sources a command's
 * handler imports are read as text; whether an option of an operator command also reaches the application is
 * `tests/cli/option-reach.test.ts`.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../../src/cli/commands.js";

const SRC = new URL("../../src/", import.meta.url).pathname;
/** The files that declare or parse options for every command: a name there is no use of it. */
const DECLARING =
  /-(?:commands?|docs|option-specs|options)\.ts$|\/cli\/(?:commands|options|parse|help)\.ts$/u;
/** These read their options: what they are called ends like a declaring file. */
const READING = /\/(?:run|shadow|mine|chaos|deploy|operator|remote|judge-gate)-options\.ts$/u;

const source = (file: string): string => readFileSync(file, "utf8");
const moduleOf = (from: string, specifier: string): string =>
  resolve(dirname(from), specifier.replace(/\.js$/u, ".ts"));

/** The module each entry of a handler table loads: `holds: async () => (await import("../holds.js")).handle`. */
const handlersIn = (file: string, prefix = ""): readonly (readonly [string, string])[] =>
  [
    ...source(SRC + file).matchAll(
      /^\s+"?([\w-]+)"?: async \(\w*\) =>\s+\(await import\("(.+?)"\)\)/gmu,
    ),
  ].map(([, name = "", specifier = ""]) => [prefix + name, moduleOf(SRC + file, specifier)]);

const HANDLERS = new Map([
  ...handlersIn("cli/handlers.ts"),
  ...handlersIn("cli/day2-handlers.ts"),
  ...handlersIn("eval/cli.ts", "eval "),
]);

/** Every source `file` imports, itself included, but for those that only declare. */
function closureOf(file: string, seen = new Set<string>()): ReadonlySet<string> {
  if (seen.has(file) || !existsSync(file)) return seen;
  if (DECLARING.test(file) && !READING.test(file)) return seen;
  seen.add(file);
  for (const [, specifier = ""] of source(file).matchAll(/(?:from|import\()\s*"(\.[^"]+)"/gu))
    closureOf(moduleOf(file, specifier), seen);
  return seen;
}

const leaves = Object.entries(COMMANDS).flatMap(([name, spec]) =>
  spec.subcommands === undefined
    ? [{ name, options: spec.options }]
    : Object.entries(spec.subcommands).map(([sub, leaf]) => ({
        name: `${name} ${sub}`,
        options: leaf.options,
      })),
);

describe("#1626: a command's own code names every option it declares", () => {
  it.each(leaves.filter((leaf) => leaf.options.length > 0))("agboss $name", ({ name, options }) => {
    const handler = HANDLERS.get(name) ?? HANDLERS.get(name.split(" ")[0] ?? "");
    if (handler === undefined) throw new Error(`no handler of agboss ${name}`);
    const code = [...closureOf(handler)].map(source).join("\n");

    const ignored = options
      .map((option) => option.name)
      .filter((option) => !code.includes(`"${option}"`) && !code.includes(`values.${option}`));

    expect(ignored).toEqual([]);
  });
});
