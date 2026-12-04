import { describe, expect, it } from "vitest";
import { FRAMEWORK_NAMES } from "../../src/eval/source-digest/framework-names.js";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, SUITE, TSCONFIG, sourceProject } from "./source-digest-project.js";

/**
 * #1467, Decision 125: the declarative subset. Every node of a sourced closure is held to a positive grammar; what is not in it
 * makes the item DEFERRED (the digest is computed all the same, the protected gate holds it), never a quiet pass. Each way out of
 * the subset is one row: the reflection, the globals, the destructuring, the wrappers and the callee shapes of the five reviews.
 */

const CASE = "case:desk-eval-suite/refund-order-7";

const analysed = (files: Readonly<Record<string, string>> = {}) => {
  const project = sourceProject({ ...FILES, ...files });
  return { project, ...staticDigestsOf(project) };
};

/** What a helper file `data.ts` that the case reads says of the case: the reasons it is deferred. */
const reasonsOf = (text: string, more: Record<string, string> = {}): readonly string[] => {
  const found = analysed({ "eval-suites/data.ts": text, ...more });
  expect(found.problems).toEqual([]);
  // the digest is there all the same: the protected gate holds the item to it
  expect(found.items.get(CASE)).toMatch(/^[0-9a-f]{64}$/);
  return found.deferred.get(CASE) ?? [];
};
const value = (code: string) => reasonsOf(`export const ORDER = ${code};\n`);

/** Each way out of the subset: the code of `ORDER`, and the node kind the reason names. */
const OUTSIDE: readonly (readonly [string, string, string])[] = [
  ["fetch", 'fetch("https://a.b")', "Identifier"],
  ["a global object", 'globalThis.fetch("a")', "Identifier"],
  ["process", "process.env.X", "Identifier"],
  ["Reflect", "Reflect.ownKeys({})", "Identifier"],
  ["eval", 'eval("1")', "Identifier"],
  ["require", 'require("node:path")', "Identifier"],
  ["require as a value", "[require]", "Identifier"],
  ["__dirname", "__dirname", "Identifier"],
  ["Function called", 'Function("return 1")()', "CallExpression"],
  ["Function made with new", 'new Function("return 1")()', "Identifier"],
  ["Function held in a variable", '(() => { const F = Function; return F("a"); })()', "Identifier"],
  ["an instantiation expression of a global", "Function<string>", "Identifier"],
  [
    "the constructor of a function",
    '(() => 1).constructor("return 1")()',
    "PropertyAccessExpression",
  ],
  [
    "a constructor read by a literal key",
    '(() => 1)["constructor"]("a")',
    "ElementAccessExpression",
  ],
  ["__proto__", "({}).__proto__", "PropertyAccessExpression"],
  ["a reflective static of Object", "Object.getPrototypeOf({})", "Identifier"],
  ["defineProperty", "Object.defineProperty({}, 'a', {})", "Identifier"],
  ["a reflective key in an object literal", "{ constructor: 1 }", "PropertyAssignment"],
  ["__proto__ as a key", "{ a: { __proto__: null } }", "PropertyAssignment"],
  [
    "a computed element key",
    '(() => { const k = "a"; return ({ a: 1 })[k]; })()',
    "ElementAccessExpression",
  ],
  ["a template key with a hole", "(() => ({ a: 1 })[`a${1}`])()", "ElementAccessExpression"],
  ["a computed key in an object", '{ ["a" + "b"]: 1 }', "ComputedPropertyName"],
  [
    "a destructuring of a reflective name",
    "(() => { const { constructor: F } = {}; return F; })()",
    "BindingElement",
  ],
  [
    "a reflective shorthand destructuring",
    "(() => { const { constructor } = {}; return constructor; })()",
    "BindingElement",
  ],
  [
    "a reflective string key destructured",
    '(() => { const { "__proto__": P } = {}; return P; })()',
    "BindingElement",
  ],
  [
    "a computed key destructured",
    '(() => { const k = "a"; const { [k]: F } = {}; return F; })()',
    "ComputedPropertyName",
  ],
  [
    "an assignment pattern",
    "(() => { let F; ({ constructor: F } = {}); return F; })()",
    "BinaryExpression",
  ],
  ["an assignment", "(() => { let a = 1; a = 2; return a; })()", "BinaryExpression"],
  ["a compound assignment", "(() => { let a = 1; a += 2; return a; })()", "BinaryExpression"],
  ["an increment", "(() => { let a = 1; a++; return a; })()", "PostfixUnaryExpression"],
  ["a prefix increment", "(() => { let a = 1; ++a; return a; })()", "PrefixUnaryExpression"],
  ["a for-of loop", "(() => { for (const a of [1]) { void a; } return 1; })()", "ForOfStatement"],
  ["a for loop", "(() => { for (;;) { break; } return 1; })()", "ForStatement"],
  ["a while loop", "(() => { while (false) {} return 1; })()", "WhileStatement"],
  ["a try", "(() => { try { return 1; } catch { return 2; } })()", "TryStatement"],
  ["a switch", "(() => { switch (1) { default: return 1; } })()", "SwitchStatement"],
  ["a generator", "(function* () { yield 1; })()", "FunctionExpression"],
  ["a function expression", "(function () { return 1; })()", "FunctionExpression"],
  ["a tagged template", "String.raw`a`", "TaggedTemplateExpression"],
  ["a dynamic import", 'import("node:fs")', "CallExpression"],
  ["import.meta", "import.meta.url", "MetaProperty"],
  ["a call of a call", "((x: number) => (y: number) => x + y)(1)(2)", "CallExpression"],
  ["a call of a parenthesised callee", "(0, Math.max)(1, 2)", "CallExpression"],
  ["a delete", "(() => { const o = { a: 1 }; return delete o.a; })()", "DeleteExpression"],
  ["a comma", "(0, 1)", "BinaryExpression"],
  ["a class expression", "class {}", "ClassExpression"],
  [
    "a method of an unknown value",
    "(() => { const o = JSON.parse('{}'); return o.run(); })()",
    "CallExpression",
  ],
  ["a safe global used as a value", "Object", "Identifier"],
  ["a member of a safe global not listed", "JSON.rawJSON", "Identifier"],
  [
    "a numeric key through a template-less string of a reserved name",
    '({})["prototype"]',
    "ElementAccessExpression",
  ],
];

describe("the declarative subset: each way out of it is a deferral that names the node kind", () => {
  it.each(OUTSIDE)("%s", (_name, code, kind) => {
    const reasons = value(code);
    expect(reasons.length).toBeGreaterThan(0);
    expect(reasons.some((one) => one.startsWith(`${kind} at eval-suites/data.ts:`))).toBe(true);
  });

  it("a reason has the node kind, the file, the line and the column", () => {
    const [first] = reasonsOf("\nexport const ORDER = process;\n");
    expect(first).toMatch(
      /^Identifier at eval-suites\/data\.ts:2:22: process is a global outside the safe list$/,
    );
  });

  it.each([
    ["a variable initialiser", "const _p = console.log('a');\n", "Identifier"],
    ["a static block", "class Z { static { Math.max(1); } }\n", "ClassStaticBlockDeclaration"],
    ["an enum", "enum E { A = 1 }\n", "EnumDeclaration"],
    ["a namespace", "namespace N { export const a = 1; }\n", "ModuleDeclaration"],
    ["a default expression with an effect", "export default console.log('a');\n", "Identifier"],
    [
      "an ambient declaration",
      "declare const fetch: (x: string) => unknown;\nconst _x = fetch('a');\n",
      "DeclareKeyword",
    ],
    [
      "a global declared ambient",
      "declare global { var process: unknown }\nconst _x = process;\n",
      "ModuleDeclaration",
    ],
    [
      "a decorator that is not the framework's",
      "function d(_c: unknown) {}\n@d\nclass A {}\n",
      "Decorator",
    ],
    ["a computed member", "class A { [`x`]() {} }\n", "ComputedPropertyName"],
    ["a label", "a: for (;;) { break a; }\n", "LabeledStatement"],
    [
      "an object with a getter that is reflective",
      "const _o = { get constructor() { return 1; } };\n",
      "GetAccessor",
    ],
    ["an export assignment", "export = 1;\n", "ExportAssignment"],
  ])("top-level %s", (_name, code, kind) => {
    const reasons = reasonsOf(`${code}export const ORDER = 1;\n`);
    expect(reasons.some((one) => one.startsWith(`${kind} at eval-suites/data.ts:`))).toBe(true);
  });

  it("an export * from a file, an import nothing uses and an export { x } from run the file: its code is held to the grammar", () => {
    const evil = { "eval-suites/evil.ts": "export const u = process.cwd();\n" };
    for (const head of [
      'export * from "./evil.js";\n',
      'export { u } from "./evil.js";\n',
      'import { u } from "./evil.js";\n',
      'import "./evil.js";\n',
    ])
      expect(reasonsOf(`${head}export const ORDER = 1;\n`, evil).join("\n")).toContain(
        "Identifier at eval-suites/evil.ts:1:",
      );
  });

  it.each([
    [
      "node:fs",
      'import { readFileSync } from "node:fs";\nexport const ORDER = readFileSync("a");\n',
      "fs#readFileSync",
    ],
    [
      "fs/promises",
      'import { readFile } from "node:fs/promises";\nexport const ORDER = readFile("a");\n',
      "fs/promises#readFile",
    ],
    ["a package", 'import got from "got";\nexport const ORDER = got("a");\n', "got#default"],
    [
      "a pure built-in module",
      'import { join } from "node:path";\nexport const ORDER = join("a");\n',
      "path#join",
    ],
    [
      "a bare import of a package",
      'import "dotenv/config";\nexport const ORDER = 1;\n',
      "dotenv/config#(side-effect)",
    ],
    [
      "a name of the framework that is no builder",
      'import { runEvalSuite } from "@agboss/core/eval";\nexport const ORDER = runEvalSuite;\n',
      "@agboss/core/eval#runEvalSuite",
    ],
  ])(
    "an import of %s is a module that is not the framework's pure helpers",
    (_name, text, line) => {
      expect(reasonsOf(text).join("\n")).toContain(
        `import ${line}: a module that is not the framework's pure helpers`,
      );
    },
  );

  it("the helpers of the framework's public eval API are in the subset, by a named import, called or named", () => {
    const text = [
      'import { EvalCascade, evalCase, sameDecision, toolCall, turn } from "@agboss/core/eval";',
      "export const ORDER = {",
      '  a: evalCase({ name: "x", turns: [turn({ text: "a" })] }),',
      "  b: EvalCascade.StopAtFirstFailure,",
      "  c: sameDecision(),",
      "};",
      "",
    ].join("\n");
    expect(reasonsOf(text)).toEqual([]);
  });

  it.each([
    [
      "a namespace import of the framework",
      'import * as evals from "@agboss/core/eval";\nexport const ORDER = evals.sameDecision();\n',
      "Identifier at eval-suites/data.ts:2:22: evals is a namespace import",
    ],
    [
      "a namespace import of a project file",
      'import * as other from "./other.js";\nexport const ORDER = other.value;\n',
      "Identifier at eval-suites/data.ts:2:22: other is a namespace import",
    ],
    [
      "the internal entry of the framework",
      'import { sha256Hex } from "@agboss/core/internal";\nexport const ORDER = sha256Hex("a");\n',
      "import @agboss/core/internal#sha256Hex",
    ],
    [
      "a default import of the framework",
      'import core from "@agboss/core";\nexport const ORDER = core;\n',
      "import @agboss/core#default",
    ],
    [
      "a framework binding taken apart",
      'import { EvalCascade } from "@agboss/core/eval";\nconst { StopAtFirstFailure } = EvalCascade;\nexport const ORDER = StopAtFirstFailure;\n',
      "VariableDeclaration at eval-suites/data.ts:2:7: a declaration that destructures",
    ],
  ])("%s is outside the subset", (_name, text, reason) => {
    expect(
      reasonsOf(text, { "eval-suites/other.ts": "export const value = 1;\n" }).join("\n"),
    ).toContain(reason);
  });

  it("a string-keyed element access is outside the subset; a written index is not", () => {
    expect(value('({ a: 1 })["a"]').join("\n")).toContain("ElementAccessExpression");
    expect(value("[1, 2][0]")).toEqual([]);
  });

  it.each([
    ["a value the checker does not know", "JSON.parse('{}').map(1)"],
    [
      "a value of a type the project declares",
      "(JSON.parse('{}') as { map(x: number): number }).map(1)",
    ],
  ])("a pure method on %s is outside the subset", (_name, code) => {
    expect(value(code).join("\n")).toContain("CallExpression");
  });

  it("a pure method on a string, an array, a Map, a Set or a RegExp is in", () => {
    expect(
      value(
        '[["a".toUpperCase(), [1].map((x) => x + 1), new Map([[1, 2]]).get(1), new Set([1]).has(1), /a/u.test("a"), (1).toFixed(2)]][0]',
      ),
    ).toEqual([]);
  });

  it("emitDecoratorMetadata makes the type annotations of a decorated class values: the item is outside", () => {
    const options = { ...JSON.parse(TSCONFIG).compilerOptions, emitDecoratorMetadata: true };
    const judge = [
      'import { Judge } from "@agboss/core";',
      '@Judge({ name: "quality-judge", threshold: 0.8, prompt: "./quality.prompt.md" })',
      "export class QualityJudge { constructor(private readonly rate: number) {} }",
      "",
    ].join("\n");
    const without = analysed({ "src/quality.judge.ts": judge });
    expect(without.deferred.get("judge:quality-judge")).toBeUndefined();
    const found = analysed({
      "src/quality.judge.ts": judge,
      "tsconfig.json": JSON.stringify({ compilerOptions: options }),
    });
    expect(found.deferred.get("judge:quality-judge")?.join("\n")).toContain(
      "Parameter at src/quality.judge.ts:3:41: a type annotation of a decorated class",
    );
  });

  it("every name of the allowlist is an export of the framework", async () => {
    const eval_ = (await import("@agboss/core/eval")) as Record<string, unknown>;
    const core = (await import("@agboss/core")) as Record<string, unknown>;
    for (const name of FRAMEWORK_NAMES) expect(name in eval_ || name in core).toBe(true);
  });
});

describe("the declarative subset: what is in it", () => {
  it("data and the plain functions that build it verify fully", () => {
    const text = [
      "const RATE = 2;",
      "const base = { a: 1, b: [1, 2, 3], c: `n=${RATE}`, d: /x/u, e: null, f: undefined };",
      "export function total(items: readonly number[], extra = 0): number {",
      "  const sum = items.map((one) => one * RATE).filter((one) => one > 1).reduce((a, b) => a + b, 0);",
      "  if (sum > 100) { throw new Error('too much'); }",
      "  return sum + extra;",
      "}",
      "const pick = ({ a, b }: { a: number; b: number[] }) => (a > 0 ? b.length : -1);",
      "class Plain { constructor(readonly n: number) {} get twice() { return this.n * 2; } }",
      "export const ORDER = {",
      "  ...base,",
      "  t: total([1, 2, 3], Math.max(1, 2)),",
      "  p: pick(base),",
      '  s: JSON.stringify(Object.keys(base)) + String(Number("3")) + "x".toUpperCase(),',
      "  k: new Plain(2).twice,",
      "  m: new Map<string, number>([['a', 1]]).get('a'),",
      "  l: Array.isArray([1]) ? [1][0] : undefined,",
      "  n: (base.b as number[])[0]!,",
      "};",
      "",
    ].join("\n");
    expect(reasonsOf(text)).toEqual([]);
  });

  it("a type, an interface and an implements clause run nothing", () => {
    const text =
      "interface I { a: 1 }\ntype T = { b: Function };\nclass A implements I { a = 1 as const; }\nexport const ORDER = { a: new A(), b: [] as Array<I>, c: undefined };\n";
    expect(reasonsOf(text)).toEqual([]);
  });

  it("a judge in code: a decorator with an object literal, a method, a destructured parameter, a verdict of the framework", () => {
    const found = analysed({
      "src/quality.judge.ts": [
        'import { Judge, JudgeVerdict, type JudgeInput } from "@agboss/core";',
        'import { WorkflowFinishTextDto } from "@agboss/core/dto";',
        "const WORDS = /\\b(shipped|delivered)\\b/iu;",
        '@Judge({ name: "quality-judge", threshold: 0.8, prompt: "./quality.prompt.md", output: WorkflowFinishTextDto })',
        "export class QualityJudge {",
        "  judge({ output }: JudgeInput<{ text: string }>): JudgeVerdict {",
        "    const metrics = { length: output.text.length };",
        "    return WORDS.test(output.text) ? JudgeVerdict.passed({ metrics }) : JudgeVerdict.failed('no', { metrics });",
        "  }",
        "}",
        "",
      ].join("\n"),
    });
    expect(found.problems).toEqual([]);
    expect(found.deferred.get("judge:quality-judge")).toBeUndefined();
    expect(found.items.get("judge:quality-judge")).toBeDefined();
  });

  it("a component's body is not read: its bare name stands, a member of it does not", () => {
    const found = analysed({
      "src/refunds.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "refunds-agent" })',
        "export class Refunds { run() { return process.cwd(); } }",
        "",
      ].join("\n"),
    });
    expect(found.deferred.get(CASE)).toBeUndefined();
  });

  it("the grammar holds the code of a case, a suite's policy and a judge alike", () => {
    const found = analysed({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "  runs: 1,",
        "  runs: 1,\n  hook: () => process.cwd(),",
      ),
    });
    expect([...found.deferred.keys()]).toEqual(["suite-policy:desk-eval-suite"]);
  });
});

describe("a deferral never moves a digest to the old one", () => {
  it("the digest of an item outside the subset still changes with its code", () => {
    const one = analysed({ "eval-suites/data.ts": "export const ORDER = process.pid;\n" });
    const two = analysed({ "eval-suites/data.ts": "export const ORDER = process.ppid;\n" });
    expect(one.deferred.has(CASE)).toBe(true);
    expect(two.items.get(CASE)).not.toBe(one.items.get(CASE));
  });

  it("a tsconfig of the project is a deferral of what resolves through it, never a quiet digest", () => {
    const options = {
      ...JSON.parse(TSCONFIG).compilerOptions,
      paths: { "@x/*": ["./*"] },
    };
    const found = analysed({ "tsconfig.json": JSON.stringify({ compilerOptions: options }) });
    expect(found.problems.map((one) => one.file)).toContain("tsconfig.json");
  });
});
