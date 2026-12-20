/**
 * #1703 AC2: `agboss features diff` — the versions of the features a tree defines, and what a person reads of their
 * difference: `+` added, `-` removed, `~` changed, each with its file and line, then the totals.
 */
import { describe, expect, it } from "vitest";
import { featureDiffLines, featureDiffOf } from "../../src/features/feature-report.js";
import { featureVersionsOf } from "../../src/features/feature-versions.js";

const HEAD = 'import { defineFeatures, Decision } from "@agboss/core";\n';
const set = (body: string): string =>
  `${HEAD}export const s = defineFeatures({ features: { ${body} } });\n`;
const b = (text: string): string => `Decision.boolean("${text}")`;

describe("#1703 AC2: the versions a tree defines", () => {
  it("AC2: each id with its hash, its file and the line of its defineFeatures call", () => {
    const { versions, problems } = featureVersionsOf([
      { name: "src/a.ts", text: `\n${set(`x: ${b("x?")}, y: ${b("y?")}`)}` },
    ]);

    expect(problems).toEqual([]);
    expect([...versions.keys()]).toEqual(["x", "y"]);
    expect(versions.get("x")).toEqual({ hash: versions.get("x")?.hash, file: "src/a.ts", line: 3 });
    expect(versions.get("x")?.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(versions.get("x")?.hash).not.toBe(versions.get("y")?.hash);
  });

  it("AC2: files are read by name whatever order they come in; an id two files define stays with the first and is a problem", () => {
    const { versions, problems } = featureVersionsOf([
      { name: "src/z.ts", text: set(`x: ${b("from z")}`) },
      { name: "src/a.ts", text: set(`x: ${b("from a")}`) },
    ]);

    expect(versions.get("x")?.file).toBe("src/a.ts");
    expect(problems).toEqual([
      { file: "src/z.ts", line: 2, message: 'feature "x" is defined twice' },
    ]);
  });

  it("AC2: a call that is not literal data is a problem of its file, with its line and message, and defines nothing", () => {
    const { versions, problems } = featureVersionsOf([
      {
        name: "src/a.ts",
        text: `${HEAD}\nexport const s = defineFeatures({ features: { x: Decision.boolean(text) } });\n`,
      },
    ]);

    expect(versions.size).toBe(0);
    expect(problems).toEqual([
      {
        file: "src/a.ts",
        line: 3,
        message: "Identifier is not literal data (no environment, IO or computed text at import)",
      },
    ]);
  });
});

describe("#1703 AC2: the diff a person reads", () => {
  const before = featureVersionsOf([
    {
      name: "old.ts",
      text: set(`gone: ${b("gone?")}, same: ${b("same?")}, moved: ${b("before")}`),
    },
  ]);
  const after = featureVersionsOf([
    {
      name: "new.ts",
      text: `\n${set(`fresh: ${b("fresh?")}, same: ${b("same?")}, moved: ${b("after")}`)}`,
    },
  ]);

  it("AC2: added, removed, changed, unchanged and the problems of both sides", () => {
    const diff = featureDiffOf("origin/main", before, after);

    expect(diff).toEqual({
      ref: "origin/main",
      added: ["fresh"],
      removed: ["gone"],
      changed: ["moved"],
      unchanged: 1,
      problems: [],
    });
    const bad = featureVersionsOf([{ name: "x.ts", text: `${HEAD}defineFeatures(1);` }]);
    expect(featureDiffOf("r", bad, bad).problems).toHaveLength(2);
  });

  it("AC2: + with the new file, - with the old file, ~ with the new file, then the totals", () => {
    const diff = featureDiffOf("origin/main", before, after);

    expect(featureDiffLines(diff, before, after)).toEqual([
      "+ fresh  (new.ts:3)",
      "- gone  (old.ts:2)",
      "~ moved  (new.ts:3)",
      "origin/main: 1 added, 1 removed, 1 changed, 1 unchanged",
    ]);
  });
});
