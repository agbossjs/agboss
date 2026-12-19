/**
 * #1703 (Spec answers 2): `[feature-set.not-declared]` is found in the source when a `decide({ features })` of a file
 * a workflow reaches asks a set the workflow does not list; each workflow, a child too, declares its own.
 */
import { describe, expect, it } from "vitest";
import { undeclaredFeaturesIn } from "../../src/analysis/feature-declarations.js";
import { featureDeclarationProblems } from "../../src/cli/check-feature-declarations.js";
import type { ComponentSource } from "../../src/cli/component-source.js";
import { projectOf } from "./project.js";

const HEAD = 'import { Decision, DecisionModel, Workflow, defineFeatures } from "@agboss/core";\n';

const SETS = `${HEAD}
export const tone = defineFeatures({ features: { a: Decision.boolean("a?"), b: Decision.boolean("b?") } });
export const other = defineFeatures({ features: { c: Decision.boolean("c?") } });
`;

const askerOf = (expression: string): string =>
  `import { tone, other } from "./sets.js";\nexport const ask = (m: { decide(r: object): unknown }) => m.decide({ state: "x", features: ${expression} });\n`;

const workflowOf = (name: string, imports: string, features: string): string =>
  `${HEAD}${imports}\n@Workflow({ name: "${name}", flow: [], ${features} } as never)\nexport class ${name} {}\n`;

const found = (files: Record<string, string>) =>
  undeclaredFeaturesIn(projectOf(files)).map(
    (one) => `${one.workflow}: ${one.file}:${String(one.line)} ${one.set}`,
  );

describe("#1703: not-declared sets in the source", () => {
  it("a set the workflow lists, and a pick of it, are declared", () => {
    expect(
      found({
        "src/sets.ts": SETS,
        "src/ask.ts": askerOf("tone"),
        "src/pick.ts": `import { tone } from "./sets.js";\nconst part = tone.pick({ ids: ["a"] });\nexport const ask = (m: { decide(r: object): unknown }) => m.decide({ state: "x", features: part });\n`,
        "src/a.workflow.ts": workflowOf(
          "A",
          'import { tone } from "./sets.js";\nimport "./ask.js";\nimport "./pick.js";',
          "features: [tone],",
        ),
      }),
    ).toEqual([]);
  });

  it("a set the workflow does not list is found at the call", () => {
    expect(
      found({
        "src/sets.ts": SETS,
        "src/ask.ts": askerOf("other"),
        "src/a.workflow.ts": workflowOf(
          "A",
          'import { tone } from "./sets.js";\nimport "./ask.js";',
          "features: [tone],",
        ),
      }),
    ).toEqual(["A: src/ask.ts:2 other"]);
  });

  it("a workflow that lists none is found for any set its files ask", () => {
    expect(
      found({
        "src/sets.ts": SETS,
        "src/ask.ts": askerOf("tone"),
        "src/a.workflow.ts": workflowOf("A", 'import "./ask.js";', ""),
      }),
    ).toEqual(["A: src/ask.ts:2 tone"]);
  });

  it("a child declares its own: the parent's list does not cover it, nor the child's files the parent", () => {
    const files = {
      "src/sets.ts": SETS,
      "src/ask.ts": askerOf("tone"),
      "src/child.workflow.ts": workflowOf("Child", 'import "./ask.js";', ""),
      "src/parent.workflow.ts": workflowOf(
        "Parent",
        'import { tone } from "./sets.js";\nimport "./child.workflow.js";',
        "features: [tone],",
      ),
    };
    // the child asks `tone` without listing it; the parent lists it and does not reach the child's files
    expect(found(files)).toEqual(["Child: src/ask.ts:2 tone"]);
  });

  it("a shared component needs the set declared in every workflow that reaches it", () => {
    expect(
      found({
        "src/sets.ts": SETS,
        "src/ask.ts": askerOf("tone"),
        "src/a.workflow.ts": workflowOf(
          "A",
          'import { tone } from "./sets.js";\nimport "./ask.js";',
          "features: [tone],",
        ),
        "src/b.workflow.ts": workflowOf("B", 'import "./ask.js";', "features: [],"),
      }),
    ).toEqual(["B: src/ask.ts:2 tone"]);
  });

  it("what cannot be followed to a constant is not seen, nor a workflow whose list is no array literal", () => {
    expect(
      found({
        "src/sets.ts": SETS,
        "src/ask.ts": `export const ask = (m: { decide(r: object): unknown }, set: unknown) => m.decide({ state: "x", features: set });\n`,
        "src/a.workflow.ts": workflowOf("A", 'import "./ask.js";', ""),
        "src/ask2.ts": askerOf("other"),
        "src/b.workflow.ts": workflowOf(
          "B",
          'import { tone } from "./sets.js";\nimport "./ask2.js";',
          "features: [...[tone]],",
        ),
      }),
    ).toEqual([]);
  });

  it("ad hoc questions are not affected", () => {
    expect(
      found({
        "src/ask.ts": `export const ask = (m: { decide(r: object): unknown }) => m.decide({ state: "x", questions: {} });\n`,
        "src/a.workflow.ts": workflowOf("A", 'import "./ask.js";', ""),
      }),
    ).toEqual([]);
  });

  it("`agboss check` says it as an error with the file as shown and the call's line", () => {
    const project = projectOf({
      "src/sets.ts": SETS,
      "src/ask.ts": askerOf("other"),
      "src/a.workflow.ts": workflowOf("A", 'import "./ask.js";', ""),
    });
    const source: ComponentSource = {
      project,
      reached: new Set(project.files),
      components: [],
      shown: (file) => `shown/${file}`,
    };

    expect(featureDeclarationProblems(source)).toEqual([
      {
        file: "shown/src/ask.ts",
        line: 2,
        code: "feature-set.not-declared",
        message: expect.stringContaining("A does not declare the feature set other") as string,
      },
    ]);
    expect(featureDeclarationProblems(undefined)).toEqual([]);
  });
});
