import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #1757: `configHash` and `snapshotHash` may move with a release, once, for whoever ran under another locale. A person's approval
 * must not move with them: no source of the approval surfaces names either hash.
 */
const SOURCE = path.join(import.meta.dirname, "../../src");

const filesIn = (folder: string): readonly string[] =>
  readdirSync(path.join(SOURCE, folder), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => path.join(folder, name));

describe("the surfaces a person approves", () => {
  it("read neither configHash nor snapshotHash", () => {
    const files = [...filesIn("trust"), ...filesIn("eval/surface")];
    const reading = files.filter((file) =>
      /configHash|snapshotHash/.test(readFileSync(path.join(SOURCE, file), "utf8")),
    );

    expect(files).toContain("trust/surface.ts");
    expect(files).toContain("eval/surface/judge-surface.ts");
    expect(reading).toEqual([]);
  });
});
