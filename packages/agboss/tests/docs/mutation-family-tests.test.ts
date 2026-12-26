/**
 * A shard split to fit the job's time limit (`<family>-<part>`) keeps its family's whole test list: a
 * part that lists fewer tests reports mutants as surviving that the family's tests kill.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = new URL("../../", import.meta.url);

// longest first where one family's name begins another's
const FAMILIES = [
  "cancel",
  "erasure",
  "fencing-effects",
  "fencing",
  "fork",
  "keys-and-calls",
  "once-child",
  "pauses",
  "pii",
  "recovery",
  "reflection",
  "root-queue",
  "undo",
  "undone-effects",
  "unwind",
];

// shards of their own before any split, whose names begin like a family's
const SEPARATE = ["cancel-stores", "cancel-x-pauses", "cancel-x-runs", "pauses-sqlite"];

const listOf = (part: string): readonly string[] => {
  const text = readFileSync(new URL(`vitest.mutation-${part}.config.ts`, pkg), "utf8");
  const body = /include:\s*\[([\s\S]*?)\n?[ \t]*\],/.exec(text)?.[1] ?? "";
  return [...body.matchAll(/"([^"]+)"/g)].map(([, test]) => String(test)).sort();
};

async function partsOf(family: string): Promise<readonly string[]> {
  const { readdir } = await import("node:fs/promises");
  const longer = FAMILIES.filter((other) => other.startsWith(`${family}-`));
  return (await readdir(pkg))
    .flatMap((file) => /^vitest\.mutation-(.+)\.config\.ts$/.exec(file)?.[1] ?? [])
    .filter((part) => part.startsWith(`${family}-`) && !SEPARATE.includes(part))
    .filter((part) => !longer.some((other) => part.startsWith(`${other}-`)));
}

describe("the parts of a split shard", () => {
  it.each(FAMILIES)("of %s list the same tests", async (family) => {
    const [first, ...rest] = await partsOf(family);

    expect(first).toBeDefined();
    const list = listOf(first ?? "");
    expect(list.length).toBeGreaterThan(0);
    for (const part of rest) expect(listOf(part), part).toStrictEqual(list);
  });
});
