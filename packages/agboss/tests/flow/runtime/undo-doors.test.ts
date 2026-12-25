/** An automatic undo starts in one place only, and begins on the tree's fence row before it runs. */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const SRC = new URL("../../../src/", import.meta.url);
const HOME = "flow/runtime/compensation";

/** The files of `src` whose text `pattern` matches. */
const filesWith = (pattern: RegExp): readonly string[] =>
  readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts"))
    .filter((path) => pattern.test(readFileSync(new URL(path, SRC), "utf8")))
    .sort();

/** The body of the top-level function `name` of `text`. */
const functionOf = (text: string, name: string): string => {
  const start = text.search(new RegExp(`function ${name}\\b`));
  return text.slice(start, text.indexOf("\n}\n", start));
};

const textOf = (file: string): string => readFileSync(new URL(`${HOME}/${file}`, SRC), "utf8");

describe("the ways an automatic undo starts", () => {
  test("one place runs an undo, and only `unwind.ts` asks it: once for an unwind, once for a late undo", () => {
    // pii/written-text.ts defines an unrelated JSON-unescape helper named undone()
    expect(filesWith(/\bundone\(/).filter((path) => path !== "pii/written-text.ts")).toEqual([
      `${HOME}/undo.ts`,
      `${HOME}/undone-entry.ts`,
    ]);
    expect(textOf("undone-entry.ts").match(/\bundone\(/g)).toHaveLength(1);
    expect(filesWith(/\bundoneOrLeft\(/)).toEqual([`${HOME}/undone-entry.ts`, `${HOME}/unwind.ts`]);
    const text = textOf("unwind.ts");
    expect(text.match(/\bundoneOrLeft\(/g)).toHaveLength(2);
    expect(functionOf(text, "lateUndo")).toContain("undoneOrLeft(");
    expect(functionOf(text, "undoneOnce")).toContain("undoneOrLeft(");
  });

  test("an unwind and a late undo begin on the row first", () => {
    const text = textOf("unwind.ts");
    expect(functionOf(text, "runEntry")).toContain("undoneOnce(");
    for (const [name, runs] of [
      ["unwound", "runEntry("],
      ["lateUndo", "undoneOrLeft("],
    ] as const) {
      const body = functionOf(text, name);
      expect(body.indexOf("begun(")).toBeGreaterThan(0);
      expect(body.indexOf("begun(")).toBeLessThan(body.indexOf(runs));
    }
  });
});
