/**
 * #1626: a command line the CLI hands out (`nextCommand`, a recommended command, a line of a hint) is pasted into a shell by a
 * person or run by an agent, and what it names — a build, a job, a thread, a suite — comes from a store, a server or a file.
 * `commandLineOf` quotes each word; here every template string of the sources that writes a value into an `agboss …`
 * line by itself is found.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));

/** A value written into a template, as the patterns below see it. */
const VALUE = "\u0000";

const HANDED_OUT: readonly RegExp[] = [
  // an option's value: `agboss … --build ${id}`, `--build=${id}`, `--reason "${text}"`
  /agboss [^`;—]*--[\w-]+[ =]["']?\0/u,
  // an id after a command and its subcommand: `agboss erase status ${jobId}`
  /agboss [a-z][\w-]* [a-z][\w-]* \0/u,
  // an id after a command, options after it: `agboss steer ${threadId} --actor …`
  /agboss [a-z][\w-]* \0 --/u,
  // nothing but words, options and values: a command line whatever it is for
  /^agboss(?: (?:[a-z][\w-]*|--[\w=-]+|"[^"]*"|<[^>]*>|\0))*\0(?:[\w-]| |\0|"[^"]*"|<[^>]*>|=)*$/u,
];

/** The templates that match and are no command line with a value in it: text, whose values are names the CLI itself knows. */
const TEXT: ReadonlySet<string> = new Set([
  "agboss gate run ${…} failed at ${…} (exit ${…}, ${…}) — ${…}",
  "${…} not written: another agboss sync holds ${…} — run npx agboss skills sync again",
]);

interface Found {
  readonly at: string;
  readonly text: string;
}

function templatesOf(file: string): readonly Found[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const found: Found[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTemplateExpression(node)) {
      const text = [node.head.text, ...node.templateSpans.map((one) => VALUE + one.literal.text)];
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      found.push({ at: `${relative(SRC, file)}:${String(line + 1)}`, text: text.join("") });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((one) => one.endsWith(".ts"))
  .map((one) => join(SRC, one));

const isHandedOut = (text: string): boolean => HANDED_OUT.some((one) => one.test(text));
const shown = (text: string): string => text.replaceAll(VALUE, "${…}");

describe("#1626: a command line is built from words", () => {
  it.each([
    `agboss holds lift --build ${VALUE}`,
    `agboss eval approve --reason "${VALUE}" --key <key>`,
    `running — check with agboss erase status ${VALUE}`,
    `agboss snapshots activate --build=${VALUE}`,
    `agboss threads ${VALUE} --dry-run`,
    `agboss ${VALUE}${VALUE}`,
  ])("finds %j", (text) => {
    expect(isHandedOut(text)).toBe(true);
  });

  it.each([
    `unknown command "${VALUE}" — see agboss help`,
    `agboss ${VALUE}: ${VALUE}`,
    `agboss dev: the check did not start: ${VALUE}`,
  ])("takes %j for text", (text) => {
    expect(isHandedOut(text)).toBe(false);
  });

  it("no source writes a value into one by itself", () => {
    const all = sources.flatMap(templatesOf).filter((one) => isHandedOut(one.text));
    expect(
      all.filter((one) => !TEXT.has(shown(one.text))).map((one) => `${one.at} ${shown(one.text)}`),
    ).toEqual([]);
    expect([...TEXT].filter((text) => !all.some((one) => shown(one.text) === text))).toEqual([]);
  });
});
