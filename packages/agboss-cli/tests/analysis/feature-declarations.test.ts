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
        message:
          "A does not declare the feature set other that this decide asks — list it in @Workflow({ features }) (every workflow, a child too, declares its own)",
      },
    ]);
    expect(featureDeclarationProblems(undefined)).toEqual([]);
  });
});

describe("#1703: what the source check follows and what it leaves", () => {
  const ASK = (expression: string): string =>
    `import { tone, other } from "./sets.js";\nexport const ask = (m: { decide(r: object): unknown }) => m.decide({ state: "x", features: ${expression} });\n`;
  const A = (imports: string, features = "features: [tone],"): string =>
    workflowOf("A", `import { tone } from "./sets.js";\n${imports}`, features);

  it("a join is a root: declared as the join, a pick of it is declared, one of its parts is not", () => {
    const sets = `${SETS}export const joined = joinFeatures(tone, other);\n`.replace(
      "defineFeatures }",
      "defineFeatures, joinFeatures }",
    );
    const head = 'import { joined, tone } from "./sets.js";\n';
    const ask = (expression: string): Record<string, string> => ({
      "src/sets.ts": sets,
      "src/ask.ts": `${head}export const ask = (m: { decide(r: object): unknown }) => m.decide({ state: "x", features: ${expression} });\n`,
      "src/a.workflow.ts": workflowOf("A", `${head}import "./ask.js";`, "features: [joined],"),
    });

    expect(found(ask("joined"))).toEqual([]);
    expect(found(ask('joined.pick({ ids: ["a"] })'))).toEqual([]);
    expect(found(ask("tone"))).toEqual(["A: src/ask.ts:2 tone"]);
  });

  it("a parenthesis, a pick, a constant that holds a pick or another constant are followed to the root", () => {
    const ask = (body: string): Record<string, string> => ({
      "src/sets.ts": SETS,
      "src/ask.ts": `import { tone, other } from "./sets.js";\n${body}\nexport const ask = (m: { decide(r: object): unknown }) => m.decide({ state: "x", features: X });\n`,
      "src/a.workflow.ts": A('import "./ask.js";'),
    });
    const files = (expression: string, body = ""): Record<string, string> => {
      const base = ask(body);
      return { ...base, "src/ask.ts": (base["src/ask.ts"] ?? "").replace("X", expression) };
    };

    expect(found(files("(other)"))).toEqual(["A: src/ask.ts:3 (other)"]);
    expect(found(files("part", 'const part = other.pick({ ids: ["c"] });'))).toEqual([
      "A: src/ask.ts:3 part",
    ]);
    expect(found(files("again", "const again = other;"))).toEqual(["A: src/ask.ts:3 again"]);
    expect(found(files("(tone)"))).toEqual([]);
    expect(found(files("part", "const part = tone.pick({ ids: ['a'] });"))).toEqual([]);
  });

  it("what is not a set constant is not seen: a call, a name of nothing, a parameter, a `let`, a loop of constants", () => {
    const body = (extra: string, expression: string): Record<string, string> => ({
      "src/sets.ts": SETS,
      "src/ask.ts": `import { other } from "./sets.js";\n${extra}\nexport const ask = (m: { decide(r: object): unknown }, param: unknown) => m.decide({ state: "x", features: ${expression} });\n`,
      "src/a.workflow.ts": workflowOf("A", 'import "./ask.js";', ""),
    });

    expect(found(body("", "build()"))).toEqual([]);
    expect(found(body("", "nowhere"))).toEqual([]);
    expect(found(body("", "param"))).toEqual([]);
    expect(found(body("let late;", "late"))).toEqual([]);
    expect(found(body("const x = y;\nconst y = x;", "x"))).toEqual([]);
    expect(found(body("const k = other.make();", "k"))).toEqual([]);
    expect(found(body("", "a.pick({})"))).toEqual([]);
    expect(found(body("", "x.pick"))).toEqual([]);
  });

  it("only a decide whose request is an object literal with features is an ask", () => {
    const file = (call: string): Record<string, string> => ({
      "src/sets.ts": SETS,
      "src/ask.ts": `import { other } from "./sets.js";\nexport const ask = (m: Record<string, (request?: unknown) => unknown>, r: object) => ${call};\n`,
      "src/a.workflow.ts": workflowOf("A", 'import "./ask.js";', ""),
    });

    expect(found(file('m.decide({ state: "x", features: other })'))).toHaveLength(1);
    expect(found(file('m.other({ state: "x", features: other })'))).toEqual([]);
    expect(found(file("m.decide()"))).toEqual([]);
    expect(found(file("m.decide(r)"))).toEqual([]);
    expect(found(file('m.decide({ state: "x" })'))).toEqual([]);
    expect(found(file('m.decide({ state: "x", featuresOf: other })'))).toEqual([]);
    expect(found(file("decide({ features: other })"))).toEqual([]);
    expect(found(file('m.decide({ state: "x", ["features"]: other })'))).toEqual([]);
  });

  it("only a framework Workflow with an object literal of options is read; an `as` on it is looked through", () => {
    const base = { "src/sets.ts": SETS, "src/ask.ts": ASK("other") };

    expect(
      found({
        ...base,
        "src/a.workflow.ts": `${HEAD}import "./ask.js";\n@Workflow()\nexport class A {}\n`,
      }),
    ).toEqual([]);
    expect(
      found({
        ...base,
        "src/a.workflow.ts": `${HEAD}import "./ask.js";\nconst o = {};\n@Workflow(o)\nexport class A {}\n`,
      }),
    ).toEqual([]);
    expect(
      found({
        ...base,
        "src/a.workflow.ts": `${HEAD}import "./ask.js";\n@Workflow({ name: "A", flow: [] } as never)\nexport class A {}\n`,
      }),
    ).toEqual(["A: src/ask.ts:2 other"]);
    expect(
      found({
        ...base,
        "src/a.workflow.ts": `${HEAD}import "./ask.js";\n@Workflow({ name: "A", flow: [], features: [tone, 1] })\nexport class A {}\n`,
      }),
    ).toEqual([]);
    expect(
      found({
        ...base,
        "src/a.workflow.ts": `${HEAD}import "./ask.js";\n@Workflow({ name: "A", flow: [], features: [] })\nexport class A {}\n`,
      }),
    ).toEqual(["A: src/ask.ts:2 other"]);
    expect(
      found({
        ...base,
        "src/a.workflow.ts": `${HEAD}import "./ask.js";\n@Workflow({ name: "A", flow: [], "features": [tone] })\nexport class A {}\n`,
      }),
    ).toEqual(["A: src/ask.ts:2 other"]);
    // a class that is a Tool, not a Workflow, is no one to declare anything
    expect(
      found({
        ...base,
        "src/t.ts": `import { Tool } from "@agboss/core";\nimport "./ask.js";\n@Tool({ name: "t" } as never)\nexport class T {}\n`,
      }),
    ).toEqual([]);
  });

  it("the files a workflow reaches: static imports and re-exports, not type imports or dynamic ones; a cycle ends", () => {
    const sets = { "src/sets.ts": SETS };
    const asker = (name: string): Record<string, string> => ({
      [`src/${name}.ts`]: `import { other } from "./sets.js";\nexport const ask = (m: { decide(r: object): unknown }) => m.decide({ state: "x", features: other });\n`,
    });
    const flow = (imports: string): Record<string, string> => ({
      "src/a.workflow.ts": workflowOf("A", imports, ""),
    });

    expect(found({ ...sets, ...asker("x"), ...flow('export * from "./x.js";') })).toEqual([
      "A: src/x.ts:2 other",
    ]);
    expect(
      found({ ...sets, ...asker("x"), ...flow('import type { ask } from "./x.js";') }),
    ).toEqual([]);
    expect(found({ ...sets, ...asker("x"), ...flow('void import("./x.js");') })).toEqual([]);
    expect(
      found({
        ...sets,
        ...asker("x"),
        "src/y.ts": 'import "./x.js";\nimport "./z.js";\n',
        "src/z.ts": 'import "./y.js";\nimport "./x.js";\n',
        ...flow('import "./y.js";\nimport "./z.js";'),
      }),
    ).toEqual(["A: src/x.ts:2 other"]);
  });

  it("a workflow that is not reached by the application is not checked; a child's files are the child's alone", () => {
    const files = {
      "src/sets.ts": SETS,
      "src/ask.ts": ASK("other"),
      "src/child.workflow.ts": workflowOf(
        "Child",
        'import { other } from "./sets.js";\nimport "./ask.js";',
        "features: [other],",
      ),
      "src/parent.workflow.ts": workflowOf("Parent", 'import "./child.workflow.js";', ""),
    };
    const project = projectOf(files);

    // the child declares its set; the parent lists none and reaches none of the child's files
    expect(undeclaredFeaturesIn(project)).toEqual([]);
    const lone = projectOf({
      "src/sets.ts": SETS,
      "src/ask.ts": ASK("other"),
      "src/a.workflow.ts": workflowOf("A", 'import "./ask.js";', ""),
    });
    expect(undeclaredFeaturesIn(lone, new Set(["src/a.workflow.ts"]))).toHaveLength(1);
    expect(undeclaredFeaturesIn(lone, new Set(["src/other.ts"]))).toEqual([]);
  });

  it("the finding says where: the line of the call's features, the workflow, the set as written", () => {
    const [one] = undeclaredFeaturesIn(
      projectOf({
        "src/sets.ts": SETS,
        "src/ask.ts": `import { other } from "./sets.js";\n\nexport const ask = (m: { decide(request: object): unknown }) => m.decide({\n  state: "x",\n  features: other,\n});\n`,
        "src/a.workflow.ts": workflowOf("A", 'import "./ask.js";', ""),
      }),
    );

    expect(one).toEqual({ file: "src/ask.ts", line: 5, workflow: "A", set: "other" });
  });

  it("a join nobody declared is found; a name that leads nowhere known, a parameter with a default and a list that is no literal are not followed", () => {
    const sets = `${SETS}export const joined = joinFeatures(tone, other);\n`.replace(
      "defineFeatures }",
      "defineFeatures, joinFeatures }",
    );
    const asks = (expression: string, prefix = ""): Record<string, string> => ({
      "src/sets.ts": sets,
      "src/ask.ts": `import { joined, other } from "./sets.js";\nimport { ghost } from "./missing.js";\n${prefix}\nexport const ask = (m: { decide(r: object): unknown }, given = other) => m.decide({ state: "x", features: ${expression} });\n`,
      "src/a.workflow.ts": workflowOf("A", 'import "./ask.js";', ""),
    });

    expect(found(asks("joined"))).toEqual(["A: src/ask.ts:4 joined"]);
    // an import of a module that is not there leads to no declaration
    expect(found(asks("ghost"))).toEqual([]);
    // only a constant is followed, never a parameter that has a default
    expect(found(asks("given"))).toEqual([]);
  });

  it("a workflow whose features are a list held elsewhere is not checked", () => {
    expect(
      found({
        "src/sets.ts": SETS,
        "src/ask.ts": askerOf("other"),
        "src/a.workflow.ts": `${HEAD}import "./ask.js";\nconst LIST = [];\n@Workflow({ name: "A", flow: [], features: LIST } as never)\nexport class A {}\n`,
      }),
    ).toEqual([]);
  });
});
