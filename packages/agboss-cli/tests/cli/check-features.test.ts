/**
 * #1703 AC1: `agboss check` finds `[feature-set.not-literal]` in a file the application reaches, with its
 * line, and says nothing of literal sets or of a file the application does not reach.
 */
import { describe, expect, it } from "vitest";
import { featureProblems } from "../../src/cli/check-features.js";
import type { ComponentSource } from "../../src/cli/component-source.js";
import { projectOf } from "../analysis/project.js";

const HEAD = 'import { defineFeatures, Decision } from "@agboss/core";\n';

const sourceOf = (
  files: Readonly<Record<string, string>>,
  reached: readonly string[],
): ComponentSource => {
  const project = projectOf(files);
  return { project, reached: new Set(reached), components: [], shown: (file) => `shown/${file}` };
};

describe("#1703 AC1: agboss check and feature sets", () => {
  it("AC1: a call that is not literal data is a problem at its line, in the file as shown", () => {
    const source = sourceOf(
      {
        "src/a.features.ts": `${HEAD}export const a = defineFeatures({\n  features: { q: Decision.boolean(process.env.Q) },\n});\n`,
      },
      ["src/a.features.ts"],
    );

    expect(featureProblems(source)).toEqual([
      {
        file: "shown/src/a.features.ts",
        line: 3,
        code: "feature-set.not-literal",
        message:
          "PropertyAccessExpression is not literal data (no environment, IO or computed text at import) — a defineFeatures call is literal data only (no environment, IO or computed text at import)",
      },
    ]);
  });

  it("AC1: literal sets, files with none and files the application does not reach are silent", () => {
    const source = sourceOf(
      {
        "src/a.features.ts": `${HEAD}export const a = defineFeatures({ features: { q: Decision.boolean("q?") } });\n`,
        "src/b.ts": "export const b = 1;\n",
        "src/c.features.ts": `${HEAD}export const c = defineFeatures({ features: { q: Decision.boolean(process.env.Q) } });\n`,
      },
      ["src/a.features.ts", "src/b.ts"],
    );

    expect(featureProblems(source)).toEqual([]);
  });

  it("AC1: an application that reaches no component source has none to check", () => {
    expect(featureProblems(undefined)).toEqual([]);
  });
});
