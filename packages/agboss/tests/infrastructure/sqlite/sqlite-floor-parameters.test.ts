/**
 * #1689 — `node:sqlite` of the engines floor (Node 22.16) binds values by position to plain `?` only: a numbered `?1` is a named
 * parameter to it, so a statement that runs on a newer Node fails there with "column index out of range". A value used twice is
 * a `?` for each use. No SQL text of the packages has a numbered parameter.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const PACKAGES = join(import.meta.dirname, "..", "..", "..", "..");

/** `?` and a number, where SQL has a parameter: after a space, a bracket, a comma or an operator. */
const NUMBERED = /(?:^|[\s(,=<>|+*/-])\?\d+/u;

/** The numbered parameters in the texts of a source — strings and templates, never its comments. */
function numberedIn(source: string): string[] {
  const found: string[] = [];
  if (!NUMBERED.test(source)) return found;
  const file = ts.createSourceFile("scanned.ts", source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    )
      if (NUMBERED.test(node.text))
        found.push(String(file.getLineAndCharacterOfPosition(node.getStart()).line + 1));
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const sources = readdirSync(PACKAGES, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap(({ name }) => {
    const src = join(PACKAGES, name, "src");
    try {
      return readdirSync(src, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".ts"))
        .map((file) => join(src, file));
    } catch {
      return [];
    }
  });

describe("a SQLite statement binds on the oldest Node the packages run on", () => {
  it("no SQL text has a numbered parameter", () => {
    const numbered = sources.flatMap((file) =>
      numberedIn(readFileSync(file, "utf8")).map((line) => `${relative(PACKAGES, file)}:${line}`),
    );

    expect(sources.length).toBeGreaterThan(500);
    expect(numbered).toEqual([]);
  });

  it.each([
    'db.prepare("SELECT ?1 AS a").get(1)',
    "db.prepare(`SELECT id FROM t WHERE a = ?1 AND b=?2`)",
    "db.prepare(`SELECT ${columns} FROM t WHERE a = ${b} OR c IN (?1,?2)`)",
  ])("the scan finds %s", (source) => {
    expect(numberedIn(source)).toEqual(["1"]);
  });

  it("a plain parameter and a comment are no finding", () => {
    expect(numberedIn('// a ?1 here\ndb.prepare("SELECT ? AS a, ? AS b").get(1, 2)')).toEqual([]);
  });
});
