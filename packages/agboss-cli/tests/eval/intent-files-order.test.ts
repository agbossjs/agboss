/** #1449: the intent change files are read in the order of their names, whatever order the file system lists them in. */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { INTENT_CHANGES_DIR, INTENT_FILE_SUFFIX } from "@agboss/core/internal";

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    // a file system that lists a folder backwards
    readdirSync: ((...args: Parameters<typeof real.readdirSync>) => {
      const listed = real.readdirSync(...args);
      return Array.isArray(listed) ? [...listed].reverse() : listed;
    }) as typeof real.readdirSync,
  };
});

const { readIntentFiles } = await import("../../src/eval/intent-files.js");

const intentText = (workflow: string, id: string): string =>
  `id: ${id}\nworkflow: ${workflow}\nstatement: orders move\nscope:\n  cohorts: [region:eu]\n`;

describe("the intent change files, as the file system lists them backwards", () => {
  it("are read by workflow and by file in the order of their names", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agboss-intent-order-")));
    for (const [workflow, id] of [
      ["w1", "a"],
      ["w1", "b"],
      ["w2", "a"],
      ["w2", "b"],
    ] as const) {
      const file = join(root, INTENT_CHANGES_DIR, workflow, `${id}${INTENT_FILE_SUFFIX}`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, intentText(workflow, id));
    }
    writeFileSync(join(root, INTENT_CHANGES_DIR, "w1", "notes.txt"), "x");
    writeFileSync(join(root, INTENT_CHANGES_DIR, "w2", "aa.txt"), "x");

    const found = readIntentFiles(root);

    expect([...found.intents.keys()]).toEqual([
      "intent-change:w1/a",
      "intent-change:w1/b",
      "intent-change:w2/a",
      "intent-change:w2/b",
    ]);
    expect(found.problems.map((one) => one.file)).toEqual([
      join(INTENT_CHANGES_DIR, "w1", "notes.txt"),
      join(INTENT_CHANGES_DIR, "w2", "aa.txt"),
    ]);
  });
});
