import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { LIMITS } from "../../src/eval/source-digest/types.js";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, SUITE, TSCONFIG, sourceProject } from "./source-digest-project.js";

/**
 * #1467, ADR-0038: the digests of suites, cases and judges — which suites there are, which files the analysis refuses, which
 * problems it names — each on a project built for it.
 */

const run = (files: Record<string, string> = {}) =>
  staticDigestsOf(sourceProject({ ...FILES, ...files }));
const problemsOf = (found: ReturnType<typeof run>): string[] =>
  found.problems.map((one) => `${one.file}: ${one.message}`);
const keys = (found: ReturnType<typeof run>): string[] => [...found.items.keys()];

/** A project of exactly these files (a tsconfig is one of them, or there is none), the application in `src/`. */
function projectOf(files: Record<string, string>): { root: string; applicationFile: string } {
  const root = mkdtempSync(join(tmpdir(), "agboss-1467-suites-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, applicationFile: join(root, "src", "desk.application.ts") };
}

describe("a project with no suite file has nothing to say, whatever else it holds", () => {
  it("not even that it has no tsconfig, or that a suite class is where no suite is read", () => {
    const found = staticDigestsOf(
      projectOf({
        "package.json": '{"name":"desk"}',
        "src/desk.application.ts": "export const desk = 1;\n",
        "src/stray.ts":
          'import { EvalSuite } from "@agboss/core/eval";\n@EvalSuite({ name: "stray-eval-suite", cases: [] })\nexport class Stray {}\n',
      }),
    );
    expect(found.problems).toEqual([]);
    expect([
      ...found.items.keys(),
      ...found.dynamicSuites.keys(),
      ...found.deferred.keys(),
    ]).toEqual([]);
  });
});

describe("which classes are suites", () => {
  it("an @EvalSuite class of a suite file, with a literal name, is a suite; an @Agent in it, and a suite in no suite file, are not", () => {
    const found = run({
      "eval-suites/desk.eval-suite.ts":
        `${SUITE}\n@Agent({ name: "inside-agent" })\nclass Inside {}\n`.replace(
          'import { EvalSuite } from "@agboss/core/eval";',
          'import { Agent } from "@agboss/core";\nimport { EvalSuite } from "@agboss/core/eval";',
        ),
      "eval-suites/data.ts": [
        'import { EvalSuite } from "@agboss/core/eval";',
        '@EvalSuite({ name: "stray-eval-suite", runs: 1, cases: [{ name: "x", turns: [] }] })',
        "export class Stray {}",
        "export const ORDER = 1;",
        "",
      ].join("\n"),
    });
    expect(keys(found)).toEqual([
      "suite-policy:desk-eval-suite",
      "case:desk-eval-suite/refund-order-7",
      "case:desk-eval-suite/refund-order-8",
      "judge:quality-judge",
    ]);
    expect(problemsOf(found)).toEqual([
      "eval-suites/data.ts: Stray is an @EvalSuite class outside the suite files: no suite digest covers it",
    ]);
  });

  it.each([
    ["a decorator that is not called", "@EvalSuite"],
    ["a call with no object literal", "@EvalSuite(options)"],
    ["a name that is not a literal", "@EvalSuite({ name: stem, runs: 1 })"],
  ])("%s is a problem, and the class is no suite", (_name, decorator) => {
    const found = run({
      "eval-suites/desk.eval-suite.ts": [
        'import { EvalSuite } from "@agboss/core/eval";',
        "const options = {};",
        'const stem = "desk";',
        decorator,
        "export class DeskSuite {}",
        "",
      ].join("\n"),
    });
    expect(problemsOf(found)).toContain(
      "eval-suites/desk.eval-suite.ts: DeskSuite: @EvalSuite is not called with an object literal that has a literal name, so its items are not known",
    );
    expect(keys(found).filter((one) => one.startsWith("suite-policy:"))).toEqual([]);
  });

  it("two suites of one name are a problem, the second is not digested", () => {
    const found = run({
      "eval-suites/desk.eval-suite.ts":
        `${SUITE}\n${SUITE.split("\n").slice(5).join("\n").replace("DeskSuite", "Second")}`.replace(
          /(\nimport[^\n]*)+\n\n(\n)?@EvalSuite/,
          "\n@EvalSuite",
        ),
    });
    expect(problemsOf(found)).toEqual(
      expect.arrayContaining([
        "eval-suites/desk.eval-suite.ts: two suites are named desk-eval-suite",
      ]),
    );
  });
});

describe("a suite file the loader would follow and the digest does not", () => {
  it("a link is refused, and nothing of it is digested", () => {
    const files = { ...FILES } as Record<string, string>;
    const project = sourceProject(files);
    const real = join(project.root, "eval-suites", "desk.eval-suite.ts");
    writeFileSync(join(project.root, "eval-suites", "real.txt"), "x");
    const target = join(project.root, "eval-suites", "linked.eval-suite.ts");
    symlinkSync(real, target);
    const found = staticDigestsOf(project);
    expect(problemsOf(found)).toEqual([
      "eval-suites/linked.eval-suite.ts: the suite file is a symbolic link",
      "eval-suites/linked.eval-suite.ts: DeskSuite is an @EvalSuite class outside the suite files: no suite digest covers it",
    ]);
    expect(keys(found)).toContain("suite-policy:desk-eval-suite");
    expect(keys(found).filter((one) => one.includes("linked"))).toEqual([]);
  });

  it("a link of the project is refused whatever the slashes of its name are", () => {
    const project = sourceProject({ ...FILES });
    symlinkSync(
      join(project.root, "eval-suites", "desk.eval-suite.ts"),
      join(project.root, "eval-suites", "back\\slash.eval-suite.ts"),
    );
    const found = staticDigestsOf(project);
    expect(problemsOf(found)).toEqual([
      "eval-suites/back/slash.eval-suite.ts: the suite file is a symbolic link",
    ]);
  });

  it("a suite file outside the project's root is refused", () => {
    const base = mkdtempSync(join(tmpdir(), "agboss-1467-outside-"));
    const inside = projectOf({ "package.json": "{}", "tsconfig.json": TSCONFIG });
    mkdirSync(join(base, "app", "src"), { recursive: true });
    mkdirSync(join(base, "app", "src", "eval-suites"), { recursive: true });
    writeFileSync(join(base, "app", "src", "eval-suites", "x.eval-suite.ts"), SUITE);
    const found = staticDigestsOf({
      root: inside.root,
      applicationFile: join(base, "app", "src", "desk.application.ts"),
    });
    expect(found.problems.map((one) => one.message)).toEqual([
      "the suite file is outside the project",
    ]);
    expect(found.problems[0]?.file.startsWith("..")).toBe(true);
    expect(found.items.size).toBe(0);
  });

  it("a file with a syntax error is a problem, the files in the order of their paths", () => {
    const found = run({
      "eval-suites/data.ts":
        'import { z } from "./zeta.js";\nimport { a } from "./alpha.js";\nexport const ORDER = { z, a };\n',
      "eval-suites/zeta.ts": "export const z = ;\n",
      "eval-suites/alpha.ts": "export const a = ;\n",
    });
    expect(problemsOf(found)).toEqual([
      "eval-suites/alpha.ts: the file has syntax errors",
      "eval-suites/zeta.ts: the file has syntax errors",
    ]);
  });

  it("the files of several items are told in the order of their paths, not of the items", () => {
    const found = run({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        '{ text: "Refund 8" }',
        "{ text: String(OTHER) }",
      ).replace(
        'import { ORDER } from "./data.js";',
        'import { ORDER } from "./data.js";\nimport { OTHER } from "./data-two.js";',
      ),
      "eval-suites/data.ts": 'import { z } from "./zeta.js";\nexport const ORDER = { z };\n',
      "eval-suites/data-two.ts": 'import { a } from "./alpha.js";\nexport const OTHER = { a };\n',
      "eval-suites/zeta.ts": "export const z = ;\n",
      "eval-suites/alpha.ts": "export const a = ;\n",
    });
    expect(problemsOf(found)).toEqual([
      "eval-suites/alpha.ts: the file has syntax errors",
      "eval-suites/zeta.ts: the file has syntax errors",
    ]);
  });

  it("a suite file's own syntax error is told, though no code of it is read", () => {
    const found = run({ "eval-suites/desk.eval-suite.ts": `${SUITE}\nimport {{ from "x";\n` });
    expect(problemsOf(found)).toContain(
      "eval-suites/desk.eval-suite.ts: the file has syntax errors",
    );
  });

  it("a project whose suites reach more files than the limit is a problem of the project", () => {
    const before = LIMITS.closureFiles;
    LIMITS.closureFiles = 1;
    try {
      expect(run().problems).toEqual([
        {
          file: ".",
          message: expect.stringMatching(
            /^the suites reach \d+ files, more than the 1 the gate reads$/,
          ) as string,
        },
      ]);
    } finally {
      LIMITS.closureFiles = before;
    }
  });

  it("a suite file's own syntax error is told too", () => {
    const found = run({ "eval-suites/desk.eval-suite.ts": `${SUITE}\nconst broken = ;\n` });
    expect(problemsOf(found)).toContain(
      "eval-suites/desk.eval-suite.ts: the file has syntax errors",
    );
  });

  it("a project of more suite files than the limit is refused whole", () => {
    const before = LIMITS.suiteFiles;
    LIMITS.suiteFiles = 1;
    try {
      const found = run({
        "eval-suites/other.eval-suite.ts": SUITE.replace(
          /desk-eval-suite/g,
          "other-eval-suite",
        ).replace("DeskSuite", "Other"),
      });
      expect(found.problems).toEqual([
        { file: ".", message: "the project has 2 suite files, more than the 1 the gate reads" },
      ]);
    } finally {
      LIMITS.suiteFiles = before;
    }
  });
});

const policyOf = (found: ReturnType<typeof run>): string | undefined =>
  found.items.get("suite-policy:desk-eval-suite");
const withSuite = (replace: string, to: string): Record<string, string> => ({
  "eval-suites/desk.eval-suite.ts": SUITE.replace(replace, to),
});

describe("the policy of a suite", () => {
  it("does not change with a case, and does with another decorator of the class", () => {
    const base = policyOf(run());
    expect(policyOf(run(withSuite('{ text: "Refund 8" }', '{ text: "Refund 9" }')))).toBe(base);
    const decorated = SUITE.replace(
      "export class DeskSuite {}",
      "@other({ a: 1 })\nexport class DeskSuite {}",
    );
    const text = (a: number): string =>
      `function other(_o: unknown) { return (_c: unknown) => undefined; }\n${decorated.replace("a: 1", `a: ${String(a)}`)}`;
    const one = policyOf(run({ "eval-suites/desk.eval-suite.ts": text(1) }));
    expect(one).not.toBe(base);
    expect(policyOf(run({ "eval-suites/desk.eval-suite.ts": text(2) }))).not.toBe(one);
  });

  it("is made of the cassettes the suite names: a tool cassette's bytes, a model cassette's, by the core's own rule", () => {
    const a = (files: Record<string, string>, suite: string) =>
      policyOf(run({ ...withSuite("  runs: 1,", `  runs: 1,\n  ${suite},`), ...files }));
    const tool = (text: string) => a({ "eval-suites/t.json": text }, 'toolCassette: "./t.json"');
    expect(tool("{}")).not.toBe(tool("[]"));
    const byDefault = (text: string) =>
      a({ "eval-suites/__cassettes__/desk-eval-suite.cassette.json": text }, "modelCassette: {}");
    expect(byDefault("{}")).not.toBe(byDefault("[]"));
    const named = (text: string, other: string) =>
      a(
        {
          "eval-suites/snap/other.cassette.json": text,
          "eval-suites/snap/desk-eval-suite.cassette.json": other,
        },
        'modelCassette: { name: "other", dir: "./snap" }',
      );
    expect(named("{}", "x")).not.toBe(named("[]", "x"));
    expect(named("{}", "x")).toBe(named("{}", "y"));
  });

  it.each([
    [
      "a tool cassette that is not a literal",
      "toolCassette: stem",
      "toolCassette is not a string literal",
    ],
    [
      "a model cassette that is not an object",
      "modelCassette: stem",
      "modelCassette is not an object literal of literals",
    ],
    [
      "a model cassette that is a method",
      "modelCassette() { return {}; }",
      "modelCassette is not an object literal of literals",
    ],
    [
      "a model cassette with a spread",
      "modelCassette: { ...stem }",
      "modelCassette is not an object literal of literals",
    ],
  ])("%s is a problem", (_name, option, message) => {
    const found = run({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "@EvalSuite",
        'const stem = { a: "x" } as never;\n@EvalSuite',
      ).replace("  runs: 1,", `  runs: 1,\n  ${option},`),
    });
    expect(problemsOf(found)).toContain(`eval-suites/desk.eval-suite.ts: ${message}`);
  });

  it("a case that names a file reads it as bytes, and one that does not name it with a literal is a problem", () => {
    const attached = (text: string) =>
      run({
        "eval-suites/desk.eval-suite.ts": SUITE.replace(
          '{ text: "Refund 8" }',
          '{ text: "Refund 8", receipt: fileFrom("./r.png") }',
        ).replace("{ EvalSuite }", "{ EvalSuite, fileFrom }"),
        "eval-suites/r.png": text,
      });
    expect(attached("x").items.get("case:desk-eval-suite/refund-order-8")).not.toBe(
      attached("y").items.get("case:desk-eval-suite/refund-order-8"),
    );
    expect(attached("x").items.get("case:desk-eval-suite/refund-order-7")).toBe(
      attached("y").items.get("case:desk-eval-suite/refund-order-7"),
    );
    const dynamic = run({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        '{ text: "Refund 8" }',
        '{ text: "Refund 8", receipt: fileFrom(stem) }',
      )
        .replace("{ EvalSuite }", "{ EvalSuite, fileFrom }")
        .replace("@EvalSuite", 'const stem = "./r.png";\n@EvalSuite'),
    });
    expect(problemsOf(dynamic)).toContain(
      "eval-suites/desk.eval-suite.ts: a case of desk-eval-suite names a fileFrom path that is not a string literal",
    );
  });
});

describe("the cases of a suite", () => {
  it("each written out has its own digest; a dataset's are added; a case of both is a problem; a bad dataset ends the suite's cases", () => {
    const records = '{"name":"from-data"}\n';
    const found = run({
      ...withSuite("  runs: 1,", '  runs: 1,\n  casesFrom: "./cases.jsonl",'),
      "eval-suites/cases.jsonl": records,
    });
    expect(keys(found)).toEqual(
      expect.arrayContaining([
        "case:desk-eval-suite/from-data",
        "case:desk-eval-suite/refund-order-7",
      ]),
    );
    expect(found.problems).toEqual([]);
    const both = run({
      ...withSuite("  runs: 1,", '  runs: 1,\n  casesFrom: "./cases.jsonl",'),
      "eval-suites/cases.jsonl": '{"name":"refund-order-7"}\n',
    });
    expect(problemsOf(both)).toContain(
      "eval-suites/desk.eval-suite.ts: desk-eval-suite has a case refund-order-7 in its dataset and in its source",
    );
    const missing = run(withSuite("  runs: 1,", '  runs: 1,\n  casesFrom: "./nowhere.jsonl",'));
    expect(keys(missing).filter((one) => one.startsWith("case:"))).toEqual([]);
    expect(missing.problems).toHaveLength(1);
  });

  it.each([
    ["a path that is not a literal", "casesFrom: stem"],
    ["a method", "casesFrom() { return []; }"],
    ["a list with a name that is not a literal", 'casesFrom: ["./a.jsonl", stem]'],
  ])("casesFrom as %s is a problem, and ends the suite's cases", (_name, option) => {
    const found = run({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "@EvalSuite",
        'const stem = "./a.jsonl";\n@EvalSuite',
      ).replace("  runs: 1,", `  runs: 1,\n  ${option},`),
    });
    expect(problemsOf(found)).toEqual([
      "eval-suites/desk.eval-suite.ts: desk-eval-suite: casesFrom is not a string literal or a list of them",
    ]);
    expect(keys(found).filter((one) => one.startsWith("case:"))).toEqual([]);
    expect(keys(found)).toContain("suite-policy:desk-eval-suite");
  });

  it("more cases than the limit are a problem, and no case of the suite is digested", () => {
    const before = LIMITS.cases;
    LIMITS.cases = 1;
    try {
      const found = run();
      expect(problemsOf(found)).toEqual([
        "eval-suites/desk.eval-suite.ts: desk-eval-suite has 2 cases written out, more than the 1 the gate reads",
      ]);
      expect(keys(found).filter((one) => one.startsWith("case:"))).toEqual([]);
    } finally {
      LIMITS.cases = before;
    }
  });

  it("a suite whose cases are built is deferred by its whole class, under the key of its suite's cases", () => {
    const found = run({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        /cases: \[[\s\S]*?\n {2}\],/,
        "cases: build(),",
      )
        .replace("import { ORDER }", "import { build }")
        .replace(
          "export class DeskSuite {}",
          "export class DeskSuite { run() { return process.cwd(); } }",
        ),
      "eval-suites/data.ts": "export const build = () => [];\n",
    });
    expect([...found.deferred.keys()]).toContain("suite-cases:desk-eval-suite");
    expect([...found.dynamicSuites.keys()]).toEqual(["desk-eval-suite"]);
  });

  it("the cases of a suite are told however they are written: evalCase of the framework, a plain object, none other", () => {
    const suiteWith = (cases: string, head = ""): Record<string, string> => ({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        /cases: \[[\s\S]*?\n {2}\],/,
        `cases: ${cases},`,
      ).replace(
        'import { EvalSuite } from "@agboss/core/eval";',
        `import { EvalSuite, evalCase } from "@agboss/core/eval";\n${head}`,
      ),
    });
    const written = (cases: string, head = ""): string[] =>
      keys(run(suiteWith(cases, head))).filter((one) => one.startsWith("case:"));
    expect(written('[evalCase({ name: "a", turns: [] }), { name: "b", turns: [] }]')).toEqual([
      "case:desk-eval-suite/a",
      "case:desk-eval-suite/b",
    ]);
    for (const cases of [
      '[evalCase({ name: "a", turns: [] }, { name: "b" })]',
      "[evalCase()]",
      "[evalCase(plain)]",
      "[plain(evalCase)]",
      '[{ name: "a" }, { name: "a" }]',
      '[{ name: "a", name: "b" }]',
      "[{ name: stem }]",
      "[...list]",
      "[7]",
      "list",
    ])
      expect(
        written(
          cases,
          'const stem = "a";\nconst list = [];\nconst plain = (_x?: unknown) => ({});',
        ),
      ).toEqual([]);
    expect(
      written('[other({ name: "a", turns: [] })]', "const other = (x: { name: string }) => x;"),
    ).toEqual([]);
  });
});

describe("a suite file's shape", () => {
  const shaped = (extra: string, name = "desk"): string[] =>
    problemsOf(
      run({
        [`eval-suites/${name}.eval-suite.ts`]: `${SUITE.replace('name: "desk-eval-suite"', `name: "${name}-eval-suite"`)}\n${extra}\n`,
      }),
    ).filter((one) => !one.includes("not exported"));

  it("the class as the argument of a decorator is no decorator use", () => {
    const text = [
      'import { EvalSuite } from "@agboss/core/eval";',
      "declare function wrap(value: unknown): (target: unknown) => void;",
      "@wrap(EvalSuite)",
      "export class Odd {}",
      "",
    ].join("\n");
    expect(
      problemsOf(
        run({
          "eval-suites/odd.eval-suite.ts": `${text}\n${SUITE.split("\n").slice(1).join("\n")}`,
        }),
      ).join("\n"),
    ).toContain("EvalSuite is used other than as a decorator");
  });

  it("a member of the class where a decorator stands is no decorator", () => {
    const text = [
      'import { EvalSuite } from "@agboss/core/eval";',
      "@EvalSuite.name",
      "export class Odd {}",
      "",
    ].join("\n");
    expect(
      problemsOf(
        run({
          "eval-suites/odd.eval-suite.ts":
            `${text}\n${SUITE.split("\n").slice(1).join("\n")}`.replace(
              "@EvalSuite.name\nexport class Odd {}\n",
              "@EvalSuite.name\nexport class Odd {}\n",
            ),
        }),
      ).join("\n"),
    ).toContain("EvalSuite is used other than as a decorator");
  });

  it.each([
    ["the class used as a value", "const a = EvalSuite;"],
    ["the call as a function", 'const b = EvalSuite({ name: "x" });'],
    ["an argument", "const c = String(EvalSuite);"],
    ["a member of a namespace by a string key", 'const d = core["EvalSuite"];'],
    ["a property of another object", "const e = other.EvalSuite;"],
    ["a member of it", "const f = EvalSuite.name;"],
  ])("%s is a use that is no decorator", (_name, extra) => {
    expect(
      shaped(
        `declare const core: Record<string, unknown>;\ndeclare const other: Record<string, unknown>;\n${extra}`,
      ),
    ).toEqual([
      "eval-suites/desk.eval-suite.ts: EvalSuite is used other than as a decorator: the class it makes is not one the digests read",
    ]);
  });

  it.each([
    ["another member of a namespace by a key", 'const a = core["Other"];'],
    ["a number key", "const b = core[1];"],
    ["a computed key", "const c = core[stem];"],
    ["a property of another name", "const d = other.Other;"],
  ])("%s is no use of EvalSuite", (_name, extra) => {
    expect(
      shaped(
        `declare const core: Record<string, unknown>;\ndeclare const other: Record<string, unknown>;\nconst stem = "x";\n${extra}`,
      ),
    ).toEqual([]);
  });

  it("a namespace member as a decorator is a decorator", () => {
    const text = [
      'import * as core from "@agboss/core/eval";',
      '@core.EvalSuite({ name: "desk-eval-suite", runs: 1, cases: [] })',
      "export class DeskSuite {}",
      "",
    ].join("\n");
    expect(problemsOf(run({ "eval-suites/desk.eval-suite.ts": text }))).toEqual([]);
  });

  it.each([
    ["a re-export", 'export { z } from "./z.js";', "a re-export"],
    ["an empty re-export", 'export {} from "./z.js";', "a re-export"],
    ["an export list", "const z = 1;\nexport { z };", "an export list"],
    ["an export =", "export = 1;", "an export assignment"],
    ["a declaration", "export const z = 1;", "a declaration"],
    [
      "a class that is no suite",
      "export class Plain {}",
      "a class that is not an @EvalSuite class",
    ],
  ])("%s is exported by a suite file that exports nothing else", (_name, extra, stray) => {
    expect(shaped(extra).filter((one) => !one.includes("is a module"))).toContain(
      `eval-suites/desk.eval-suite.ts: the suite file exports ${stray}: a suite file exports its @EvalSuite classes and nothing else`,
    );
  });

  it.each([
    ["an empty export", "export {};"],
    [
      "a type export",
      'export type { T } from "./z.js";\nexport interface I { a: 1 }\nexport type T2 = number;',
    ],
  ])("%s is nothing the loader would take for a suite", (_name, extra) => {
    expect(shaped(extra).filter((one) => one.includes("exports"))).toEqual([]);
  });

  it("a suite class that is not exported where it is declared is a problem of its own file only", () => {
    const found = run({
      "eval-suites/second.eval-suite.ts": SUITE.replace(/desk-eval-suite/g, "second-eval-suite")
        .replace("export class DeskSuite", "class Second")
        .replace("QualityJudge", "QJ2"),
    });
    expect(problemsOf(found).filter((one) => one.includes("exported where"))).toEqual([
      "eval-suites/second.eval-suite.ts: Second is an @EvalSuite class that is not exported where it is declared",
    ]);
  });

  it("a suite file with no suite is a problem, a JavaScript one is not analysed", () => {
    const found = run({
      "eval-suites/empty.eval-suite.ts": "export {};\n",
      "eval-suites/legacy.eval-suite.js": "export class A {}\n",
      "eval-suites/odd.ts.eval-suite.js": "export class B {}\n",
      "eval-suites/modern.eval-suite.mts": SUITE.replace(
        /desk-eval-suite/g,
        "modern-eval-suite",
      ).replace("DeskSuite", "Modern"),
    });
    expect(problemsOf(found)).toEqual(
      expect.arrayContaining([
        "eval-suites/empty.eval-suite.ts: the suite file has no @EvalSuite class: the loader would still run its code",
        "eval-suites/legacy.eval-suite.js: the suite file is JavaScript: it is not analysed, so its code cannot be digested",
        "eval-suites/odd.ts.eval-suite.js: the suite file is JavaScript: it is not analysed, so its code cannot be digested",
      ]),
    );
    expect(keys(found)).toContain("suite-policy:modern-eval-suite");
  });
});

describe("the digest of a judge", () => {
  const JUDGE = (extra: string, name = '"quality-judge"'): string =>
    [
      'import { Judge } from "@agboss/core";',
      "const stem = 'quality-judge';",
      `@Judge({ name: ${name}, threshold: 0.8${extra} })`,
      "export class QualityJudge {}",
      "",
    ].join("\n");
  const judgeDigest = (files: Record<string, string>): string | undefined =>
    run(files).items.get("judge:quality-judge");

  it("is of its class, its prompt files and its fixtures: each changes it, an inline prompt does not", () => {
    const withPrompt = (text: string, prompt = ', prompt: "./quality.prompt.md"') =>
      judgeDigest({
        "src/quality.judge.ts": JUDGE(prompt),
        "src/quality.prompt.md": text,
      });
    expect(withPrompt("a")).not.toBe(withPrompt("b"));
    expect(withPrompt("a")).toBe(withPrompt("a"));
    const inline = (prompt: string) =>
      judgeDigest({
        "src/quality.judge.ts": `import { inline } from "@agboss/core";\n${JUDGE(`, prompt: ${prompt}`)}`,
      });
    // an inline text is in the class, a file is not: only the class's own text tells two inline prompts apart
    expect(inline('inline("one")')).not.toBe(inline('inline("two")'));
    expect(inline('inline("one")')).toBe(
      "bfff88a5a7a2278c89487918c255172138601eb9ac2e06d96ef3f579e9a35691",
    );
  });

  it("with no prompt, or a prompt that is not written out, has no prompt line, the second a problem; pinned like the others", () => {
    expect(judgeDigest({ "src/quality.judge.ts": JUDGE("") })).toBe(
      "df44ed7798d0a0e4730e09c4b5fa2368482f5d02ca965da526ada4f1d35a73ef",
    );
    const computed = run({ "src/quality.judge.ts": JUDGE(", prompt: stem") });
    expect(computed.items.get("judge:quality-judge")).toBe(
      "3e212e4eb7ef42d75d5515e8e5a1facb19a5ad171ea702395eb9707ad6114017",
    );
    expect(problemsOf(computed)).toEqual([
      "src/quality.judge.ts: QualityJudge: the prompt is not written out as paths and inline texts, so its files cannot be told",
    ]);
  });

  it("a judge whose name is not a literal is a problem and no item, and a suite's agent in judges is no judge", () => {
    const found = run({ "src/quality.judge.ts": JUDGE("", "stem") });
    expect(problemsOf(found)).toEqual([
      "src/quality.judge.ts: QualityJudge: the judge's name is not a string literal",
    ]);
    expect([...found.items.keys()].filter((one) => one.startsWith("judge:"))).toEqual([]);
    const agent = run({
      "src/refunds.agent.ts": FILES["src/refunds.agent.ts"] ?? "",
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "judges: [QualityJudge]",
        "judges: [QualityJudge, Refunds]",
      ),
    });
    expect([...agent.items.keys()].filter((one) => one.startsWith("judge:"))).toEqual([
      "judge:quality-judge",
    ]);
  });

  it("is a syntax error's problem when the judge's file has one", () => {
    const found = run({ "src/quality.judge.ts": `${JUDGE("")}\nconst broken = ;\n` });
    expect(problemsOf(found)).toContain("src/quality.judge.ts: the file has syntax errors");
  });

  it("holds the fixtures of the suites that name it: one set, never two, a file that cannot be read a problem", () => {
    const FIXTURES = (kind: string): string => `{"id":"a","kind":"${kind}"}\n`;
    const same = run({
      "eval-suites/judges/quality-judge.fixtures.jsonl": FIXTURES("mustPass"),
    });
    expect(same.problems).toEqual([]);
    const second = SUITE.replace(/desk-eval-suite/g, "second-eval-suite").replace(
      "DeskSuite",
      "Second",
    );
    const two = (a: string, b: string) =>
      run({
        "eval-suites/judges/quality-judge.fixtures.jsonl": a,
        "src/eval-suites/judges/quality-judge.fixtures.jsonl": b,
        "src/eval-suites/second.eval-suite.ts": second
          .replace('"../src/desk.workflow.js"', '"../desk.workflow.js"')
          .replace('"../src/refunds.agent.js"', '"../refunds.agent.js"')
          .replace('"../src/quality.judge.js"', '"../quality.judge.js"')
          .replace('"./data.js"', '"../../eval-suites/data.js"'),
      });
    const different = two(FIXTURES("mustPass"), FIXTURES("mustFail"));
    expect(problemsOf(different)).toContain(
      "src/quality.judge.ts: judge quality-judge has different fixtures files in different suites: a judge is one signed item with one set of fixtures",
    );
    // pinned: the two sets, sorted, joined by a comma
    expect(different.items.get("judge:quality-judge")).toBe(
      "2bd05f0027ea9fec59c1e65e2c37a2cb26d6c2374590fc9b1bffb6a4fb7e2048",
    );
    const swapped = two(FIXTURES("mustFail"), FIXTURES("mustPass"));
    expect(swapped.items.get("judge:quality-judge")).toBe(
      different.items.get("judge:quality-judge"),
    );
    expect(two(FIXTURES("mustPass"), FIXTURES("mustPass")).problems).toEqual([]);
    // two fixtures files that cannot be read are told in the order of their folders, whichever suite was read first
    for (const [root, nested] of [
      ["dir", "link"],
      ["link", "dir"],
    ] as const) {
      const project = sourceProject({
        ...FILES,
        "src/eval-suites/second.eval-suite.ts": second
          .replace('"../src/desk.workflow.js"', '"../desk.workflow.js"')
          .replace('"../src/refunds.agent.js"', '"../refunds.agent.js"')
          .replace('"../src/quality.judge.js"', '"../quality.judge.js"')
          .replace('"./data.js"', '"../../eval-suites/data.js"'),
      });
      const place = (kind: string, dir: string): void => {
        const path = join(project.root, dir, "judges", "quality-judge.fixtures.jsonl");
        mkdirSync(kind === "dir" ? path : dirname(path), { recursive: true });
        if (kind === "link") symlinkSync(join(project.root, "package.json"), path);
      };
      place(root, "eval-suites");
      place(nested, "src/eval-suites");
      expect(
        problemsOf(staticDigestsOf(project)).filter((one) => one.includes("fixtures.jsonl")),
      ).toEqual([
        root === "dir"
          ? "src/quality.judge.ts: judges/quality-judge.fixtures.jsonl is not a regular file"
          : "src/quality.judge.ts: judges/quality-judge.fixtures.jsonl is a symbolic link",
        root === "dir"
          ? "src/quality.judge.ts: judges/quality-judge.fixtures.jsonl is a symbolic link"
          : "src/quality.judge.ts: judges/quality-judge.fixtures.jsonl is not a regular file",
      ]);
    }
    const broken = run({ "eval-suites/judges/quality-judge.fixtures.jsonl": "{ not json\n" });
    expect(problemsOf(broken)).toContain(
      "src/quality.judge.ts: judges/quality-judge.fixtures.jsonl is not JSON lines",
    );
  });
});
