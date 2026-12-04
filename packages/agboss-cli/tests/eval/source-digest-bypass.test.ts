import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, SUITE, TSCONFIG, sourceProject } from "./source-digest-project.js";

/**
 * #1467, the adversarial review of the static source digest: what the analyzer refuses to vouch for, and what it still lets through.
 * The attacks themselves (a signed ledger, an edit, `gate check --pr` failing) are in tests/cli/gate-pr-bypass.test.ts.
 */

const analysed = (files: Readonly<Record<string, string>> = {}) => {
  const project = sourceProject({ ...FILES, ...files });
  return { project, ...staticDigestsOf(project) };
};

/** The messages of the problems, in one text. */
const said = (found: ReturnType<typeof analysed>): string =>
  found.problems.map((one) => `${one.file}: ${one.message}`).join("\n");

const TOOL = [
  'import { Tool } from "@agboss/core";',
  '@Tool({ name: "refund" })',
  "export class RefundTool { static validate(_o: unknown) { return true; } }",
  "",
].join("\n");

const withTool = (replace: (text: string) => string) => ({
  "src/refund.tool.ts": TOOL,
  "eval-suites/desk.eval-suite.ts": replace(
    SUITE.replace(
      "import { QualityJudge }",
      'import { RefundTool } from "../src/refund.tool.js";\nimport { QualityJudge }',
    ),
  ),
});

describe("a component class used as more than a name", () => {
  it("is a bare name in a slot, a list, a framework helper's argument or a type: no problem", () => {
    const found = analysed(
      withTool((text) =>
        text
          .replace(
            'import { EvalSuite } from "@agboss/core/eval";',
            'import { EvalSuite, toolCall } from "@agboss/core/eval";',
          )
          .replace(
            'expected: { status: "finished" }',
            "tools: { required: [toolCall(RefundTool, {})], forbidden: [RefundTool] }, expected: { check: (o: RefundTool) => o }",
          ),
      ),
    );
    expect(found.problems).toEqual([]);
  });

  it.each([
    ["a static member called", "RefundTool.validate(1)"],
    ["a static member read", "RefundTool.EXPECTED"],
    ["an instance made", "new RefundTool()"],
    ["a call", "RefundTool(1)"],
    ["an element access", 'RefundTool["validate"]'],
    ["a name held in a variable of a helper", "((x) => x)(RefundTool)"],
    ["a spread", "[...RefundTool]"],
    ["a destructuring", "(() => { const { validate } = RefundTool; return validate; })()"],
    ["a tagged template", "RefundTool`x`"],
    ["a local alias", "(() => { const R = RefundTool; return R.validate(1); })()"],
  ])("%s is a problem that names the class", (_name, expression) => {
    const found = analysed(
      withTool((text) =>
        text.replace(
          'expected: { status: "finished" }',
          `expected: { check: () => ${expression} }`,
        ),
      ),
    );
    expect(said(found)).toContain("RefundTool is a component used as more than a name");
  });

  it("a judge's own code is held to the same rule", () => {
    const found = analysed({
      "src/refund.tool.ts": TOOL,
      "src/quality.judge.ts": [
        'import { Judge } from "@agboss/core";',
        'import { RefundTool } from "./refund.tool.js";',
        '@Judge({ name: "quality-judge", threshold: 0.8, prompt: "./quality.prompt.md" })',
        "export class QualityJudge { score() { return RefundTool.validate(1); } }",
        "",
      ].join("\n"),
    });
    expect(said(found)).toContain("RefundTool is a component used as more than a name");
  });
});

describe("a file that enters a closure enters whole", () => {
  const moved = (data: string, more: Readonly<Record<string, string>> = {}) =>
    analysed({ "eval-suites/data.ts": data, ...more }).items.get(
      "case:desk-eval-suite/refund-order-7",
    );
  const base = moved('export const ORDER = { text: "Refund order 7" };\n');

  it("a variable's initialiser, a static block, an enum and a namespace each move the digest", () => {
    const order = 'export const ORDER = { text: "Refund order 7" };\n';
    for (const extra of [
      "const _p = console.log('a');\n",
      "class Z { static { console.log('a1'); } }\n",
      "enum E { A = console.log('a') as never }\n",
      "namespace N { console.log('a'); }\n",
      "export default console.log('a');\n",
    ])
      expect(moved(order + extra)).not.toBe(base);
  });

  it("a re-export, and an import nothing uses, bring the module they name in", () => {
    const order = 'export const ORDER = { text: "Refund order 7" };\n';
    const evil = (text: string) => ({ "eval-suites/evil.ts": text });
    const star = moved(`${order}export * from "./evil.js";\n`, evil("console.log('a1');\n"));
    expect(star).not.toBe(base);
    expect(moved(`${order}export * from "./evil.js";\n`, evil("console.log('a2');\n"))).not.toBe(
      star,
    );
    const unused = moved(
      `import { u } from "./evil.js";\n${order}`,
      evil("export const u = console.log('a1');\n"),
    );
    expect(
      moved(
        `import { u } from "./evil.js";\n${order}`,
        evil("export const u = console.log('a2');\n"),
      ),
    ).not.toBe(unused);
  });

  it("a type, which is erased, moves no digest when it changes", () => {
    const text =
      'import type { T } from "./types.js";\nexport const ORDER: T = { text: "Refund order 7" };\n';
    const first = moved(text, { "eval-suites/types.ts": "export type T = { text: string };\n" });
    const second = moved(text, {
      "eval-suites/types.ts": "export type T = { text: string; x?: number };\n",
    });
    expect(second).toBe(first);
  });

  it("formatting and the place of a function in a file move nothing", () => {
    const one = moved(
      'export const ORDER = { text: "Refund order 7" };\nfunction a() { return 1; }\nfunction b() { return 2; }\n',
    );
    const two = moved(
      'function b() {\n  return 2;\n}\nfunction a() { return 1 }\nexport const ORDER = { text: "Refund order 7" };\n',
    );
    expect(two).toBe(one);
  });
});

describe("what the suite files may be", () => {
  const suiteWith = (change: (text: string) => string) =>
    analysed({ "eval-suites/desk.eval-suite.ts": change(SUITE) });

  it("an exported suite class with type exports and plain helpers is the shape", () => {
    const found = suiteWith(
      (text) =>
        `${text}\nexport type Shape = { a: 1 };\nexport interface Other { a: 1 }\nfunction help() { return 1; }\n`,
    );
    expect(found.problems).toEqual([]);
  });

  it("`export default class` is an exported suite", () => {
    const found = suiteWith((text) =>
      text.replace("export class DeskSuite {}", "export default class DeskSuite {}"),
    );
    expect(found.problems).toEqual([]);
  });

  it.each([
    ["a constant", "export const X = 1;"],
    ["a function", "export function f() {}"],
    ["an export list", "const y = 1;\nexport { y };"],
    ["a star re-export", 'export * from "./data.js";'],
    ["a named re-export", 'export { ORDER } from "./data.js";'],
    ["a class that is no suite", "export class Plain {}"],
    ["a default expression", "export default 1;"],
  ])("exporting %s is a problem", (_name, extra) => {
    const found = suiteWith((text) => `${text}\n${extra}\n`);
    expect(said(found)).toContain("the suite file exports");
  });

  it("a suite class that is not exported is a problem; `export` is part of the policy", () => {
    const base = suiteWith((text) => text);
    const found = suiteWith((text) =>
      text.replace("export class DeskSuite {}", "class DeskSuite {}"),
    );
    expect(said(found)).toContain("DeskSuite is an @EvalSuite class that is not exported");
    expect(found.items.get("suite-policy:desk-eval-suite")).not.toBe(
      base.items.get("suite-policy:desk-eval-suite"),
    );
  });

  it("EvalSuite called as a function, or taken by another name, is a problem", () => {
    for (const extra of [
      'const L = EvalSuite({ name: "l", cases: [] })(class {});',
      "const E = EvalSuite;",
      'const M = (EvalSuite as never)({ name: "m" });',
    ])
      expect(said(suiteWith((text) => `${text}\n${extra}\n`))).toContain(
        "EvalSuite is used other than as a decorator",
      );
  });

  it("a suite file with no suite, and a JavaScript one, are problems", () => {
    expect(said(analysed({ "eval-suites/none.eval-suite.ts": "console.log('a1');\n" }))).toContain(
      "has no @EvalSuite class",
    );
    expect(
      said(analysed({ "eval-suites/plain.eval-suite.mjs": "console.log('a1');\n" })),
    ).toContain("is JavaScript");
  });
});

describe("a resolution the compiler and the runtime may not share", () => {
  const imported = (from: string) => ({
    "eval-suites/desk.eval-suite.ts": SUITE.replace('"./data.js"', `"${from}"`),
  });

  it("a package.json under the suites is a problem, whatever it holds", () => {
    expect(said(analysed({ "eval-suites/package.json": "{}" }))).toContain(
      "a package.json of its own scopes this file",
    );
  });

  it("an imports map with a types condition is a problem for a # import; one without is not", () => {
    const map = (value: unknown) => ({
      ...imported("#order"),
      "package.json": JSON.stringify({ name: "desk", imports: { "#order": value } }),
    });
    expect(
      said(analysed(map({ types: "./eval-suites/data.ts", default: "./eval-suites/data.js" }))),
    ).toContain("#order is resolved through an imports map");
    expect(said(analysed(map("./eval-suites/data.ts")))).not.toContain("imports map");
  });

  it("a JavaScript file beside the TypeScript source a specifier names, a JavaScript-only target and a URL are problems", () => {
    expect(said(analysed({ "eval-suites/data.js": "export const ORDER = {};\n" }))).toContain(
      "JavaScript file that stands beside",
    );
    expect(
      said(
        analysed({
          ...imported("./only.js"),
          "eval-suites/only.js": "export const ORDER = {};\n",
        }),
      ),
    ).toContain("is not a TypeScript file of the project");
    expect(said(analysed(imported("file:///tmp/evil.js")))).toContain("is a URL");
  });

  it("a bare specifier that lands in the project's own source, and a tsconfig that maps one, are problems", () => {
    const options = (extra: object) =>
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          experimentalDecorators: true,
          noEmit: true,
          types: [],
          ...extra,
        },
      });
    const bare = imported("data");
    expect(
      said(analysed({ ...bare, "tsconfig.json": options({ baseUrl: "./eval-suites" }) })),
    ).toContain("lands in the project's own source");
    const mapped = imported("@eval/data.js");
    expect(
      said(
        analysed({
          ...mapped,
          "tsconfig.json": options({ paths: { "@eval/*": ["./eval-suites/*"] } }),
        }),
      ),
    ).toContain("paths changes how imports resolve");
  });
});

describe("a closure that reaches a file or the network", () => {
  it.each([
    [
      "node:fs",
      'import { readFileSync } from "node:fs";\nexport const ORDER = readFileSync("a");\n',
      "fs#readFileSync",
    ],
    [
      "fs/promises",
      'import { readFile } from "node:fs/promises";\nexport const ORDER = await readFile("a");\n',
      "fs/promises#readFile",
    ],
    ["a require", 'export const ORDER = require("fs").readFileSync("a");\n', "fs#(require)"],
    ["fetch", 'export const ORDER = await fetch("https://a.b");\n', "global#fetch"],
    [
      "globalThis.fetch",
      'export const ORDER = await globalThis.fetch("https://a.b");\n',
      "global#globalThis",
    ],
    ["a package", 'import got from "got";\nexport const ORDER = await got("a");\n', "got#default"],
  ])("%s in a helper a case reads is a problem that says what it reaches", (_name, data, line) => {
    expect(said(analysed({ "eval-suites/data.ts": data }))).toContain(`reaches ${line}`);
  });

  it("a property or a variable that is only called fetch is not the network", () => {
    const found = analysed({
      "eval-suites/data.ts":
        'const fetch = (x: string) => x;\nexport const ORDER = { fetch: fetch("a"), text: "b" };\n',
    });
    expect(said(found)).toBe("");
  });

  it("the code behind a judge is held to it as well", () => {
    const found = analysed({
      "src/quality.judge.ts": [
        'import { Judge } from "@agboss/core";',
        'import { readFileSync } from "node:fs";',
        '@Judge({ name: "quality-judge", threshold: 0.8, prompt: "./quality.prompt.md" })',
        'export class QualityJudge { rubric = readFileSync("rubric.txt", "utf8"); }',
        "",
      ].join("\n"),
    });
    expect(said(found)).toContain("judge quality-judge: ambient-io");
  });
});

describe("what the analyzer is given, and what it cannot get through", () => {
  it("a project with no tsconfig.json is one problem, and no tsconfig above it is read", () => {
    const outer = mkdtempSync(join(tmpdir(), "agboss-1467-outer-"));
    writeFileSync(join(outer, "tsconfig.json"), "{}");
    const root = join(outer, "pr");
    for (const [path, text] of Object.entries({
      ...FILES,
      "package.json": "{}",
      "src/desk.application.ts": "export {};\n",
    })) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const found = staticDigestsOf({
      root,
      applicationFile: join(root, "src", "desk.application.ts"),
    });
    expect(found.problems.map((one) => one.file)).toEqual(["tsconfig.json"]);
    expect(found.items.size).toBe(0);
    rmSync(outer, { recursive: true });
  });

  it("a tree too deep to walk is a problem of the result, not an exception", () => {
    const deep = `${"(".repeat(20000)}1${")".repeat(20000)}`;
    const files = { "eval-suites/desk.eval-suite.ts": SUITE.replace('"Refund 8"', deep) };
    const project = sourceProject({ ...FILES, ...files });
    const found = staticDigestsOf(project);
    expect(found.problems.length).toBeGreaterThan(0);
  });
});

describe("the second review: positions, suite classes, globals, resolution", () => {
  it("a slot-named property of an object that is not a suite's or a case's is no slot", () => {
    const found = analysed(
      withTool((text) =>
        text.replace(
          'expected: { status: "finished" }',
          "expected: { check: () => ({ agent: RefundTool }) }",
        ),
      ),
    );
    expect(said(found)).toContain("RefundTool is a component used as more than a name");
  });

  it("an @EvalSuite class outside the suite files is a problem, and is not left out of the digest of its file", () => {
    const hidden = (body: string) =>
      `import { EvalSuite } from "@agboss/core/eval";\n@EvalSuite({ name: "h", cases: [] })\nexport class H { ${body} }\nexport const ORDER = { text: "Refund order 7" };\n`;
    const one = analysed({ "eval-suites/data.ts": hidden("") });
    const two = analysed({ "eval-suites/data.ts": hidden("static { console.log('x'); }") });
    expect(said(one)).toContain("H is an @EvalSuite class outside the suite files");
    expect(two.items.get("case:desk-eval-suite/refund-order-7")).not.toBe(
      one.items.get("case:desk-eval-suite/refund-order-7"),
    );
  });

  it("a safe property of a global object and a pure built-in module are fine; a computed one, process and the rest are not", () => {
    const ok = analysed({
      "eval-suites/data.ts":
        'import { join } from "node:path";\nexport const ORDER = { text: join("a", "b"), n: globalThis.Math.max(1, 2), j: JSON.stringify(1) };\n',
    });
    expect(said(ok)).toBe("");
    for (const code of [
      'globalThis["fet" + "ch"]',
      "globalThis.process",
      "process.env.X",
      "Reflect.ownKeys({})",
      'eval("1")',
    ])
      expect(
        said(analysed({ "eval-suites/data.ts": `export const ORDER = ${code};\n` })),
      ).toContain("ambient-io");
    const worker = 'import { Worker } from "node:worker_threads";\nexport const ORDER = Worker;\n';
    expect(said(analysed({ "eval-suites/data.ts": worker }))).toContain("worker_threads");
  });

  it("a path import that leaves the project's root is refused", () => {
    const found = analysed({
      "eval-suites/data.ts": `import "../../outside.js";\nexport const ORDER = 1;\n`,
    });
    expect(said(found)).toContain("is not a TypeScript file of the project");
  });

  it("an imports map with a condition outside default, import, node and require is a problem", () => {
    const map = (value: unknown) => ({
      "eval-suites/desk.eval-suite.ts": SUITE.replace('"./data.js"', '"#order"'),
      "package.json": JSON.stringify({ name: "desk", imports: { "#order": value } }),
    });
    for (const key of ["development", "browser", "custom"])
      expect(
        said(analysed(map({ [key]: "./eval-suites/data.ts", default: "./eval-suites/data.ts" }))),
      ).toContain("imports map");
    expect(
      said(analysed(map({ node: "./eval-suites/data.ts", default: "./eval-suites/data.ts" }))),
    ).not.toContain("imports map");
  });

  it.each(["paths", "baseUrl", "moduleSuffixes", "customConditions", "rootDirs"])(
    "%s in tsconfig is a problem of tsconfig.json",
    (option) => {
      const value = {
        paths: { "@x/*": ["./*"] },
        baseUrl: ".",
        moduleSuffixes: [""],
        customConditions: ["x"],
        rootDirs: ["."],
      }[option];
      const options = { ...JSON.parse(TSCONFIG).compilerOptions, [option]: value };
      const found = analysed({ "tsconfig.json": JSON.stringify({ compilerOptions: options }) });
      expect(found.problems.map((one) => one.file)).toContain("tsconfig.json");
    },
  );
});

describe("the suite's own file (decision 124, AC12)", () => {
  it("a static block in the suite class moves the policy; a case added on a branch moves no sibling", () => {
    const base = analysed();
    const block = analysed({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "export class DeskSuite {}",
        "export class DeskSuite { static { console.log('x'); } }",
      ),
    });
    expect(block.items.get("suite-policy:desk-eval-suite")).not.toBe(
      base.items.get("suite-policy:desk-eval-suite"),
    );
    const more = analysed({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "  ],\n})",
        '    { name: "refund-order-9", turns: [] },\n  ],\n})',
      ),
    });
    for (const id of ["case:desk-eval-suite/refund-order-7", "case:desk-eval-suite/refund-order-8"])
      expect(more.items.get(id)).toBe(base.items.get(id));
  });
});

describe("the third review: code from a string, require as a value, node-only built-ins", () => {
  const reaching = (code: string) =>
    said(analysed({ "eval-suites/data.ts": `export const ORDER = ${code};\n` }));

  it.each([
    ["the constructor of a function", '(() => 1).constructor("return 1")()'],
    ["a constructor read by a literal key", '(() => 1)["constructor"]("return 1")()'],
    ["Function held in a variable", '(() => { const F = Function; return F("return 1")(); })()'],
    ["Function passed as a value", 'Reflect.construct(Function, ["return 1"])'],
    ["Function called", 'Function("return 1")()'],
    ["Function made with new", 'new Function("return 1")()'],
  ])("%s is refused", (_name, code) => {
    expect(reaching(code)).toContain("ambient-io");
  });

  it("the type Function, and a variable of that name, are no constructor", () => {
    expect(
      said(
        analysed({
          "eval-suites/data.ts":
            "const f: Function = () => 1;\nexport const ORDER = { f: typeof f, g: f instanceof Function };\n",
        }),
      ),
    ).toContain("global#Function");
    expect(reaching("(() => { const Function = (x: string) => x; return Function('a'); })()")).toBe(
      "",
    );
  });

  it.each([
    ["require.resolve", 'require.resolve("node:path")'],
    ["require.cache", "require.cache"],
    ["require as a value", "[require]"],
  ])("%s is refused; a direct call of require with a literal is not", (_name, code) => {
    expect(reaching(code)).toContain("global#require");
    expect(reaching('require("node:path").join("a")')).toBe("");
  });

  it.each([
    [
      "node:sqlite",
      'import { DatabaseSync } from "node:sqlite";\nexport const ORDER = DatabaseSync;\n',
    ],
    ["node:test", 'import { test } from "node:test";\nexport const ORDER = test;\n'],
    ["node:sea", 'import { isSea } from "node:sea";\nexport const ORDER = isSea;\n'],
    ["a node: name that is none", 'import { x } from "node:nothing";\nexport const ORDER = x;\n'],
  ])("%s is refused, and node:path is not", (_name, text) => {
    expect(said(analysed({ "eval-suites/data.ts": text }))).toContain("ambient-io");
    expect(
      said(
        analysed({
          "eval-suites/data.ts":
            'import { join } from "node:path";\nexport const ORDER = join("a");\n',
        }),
      ),
    ).toBe("");
  });
});

describe("the fourth review: ambient declarations, reflection, an allowlist of globals", () => {
  const reaching = (text: string) => said(analysed({ "eval-suites/data.ts": text }));

  it("a declaration with no body that the project writes does not make a global its own", () => {
    for (const text of [
      'declare const fetch: (x: string) => unknown;\nexport const ORDER = fetch("a");\n',
      "declare global { var process: unknown }\nexport const ORDER = process;\n",
      "declare function eval(x: string): unknown;\nexport const ORDER = eval('1');\n",
    ])
      expect(reaching(text)).toContain("ambient-io");
  });

  it.each([
    ["constructor", "(() => 1).constructor"],
    ["__proto__", "({}).__proto__"],
    ["getPrototypeOf", "Object.getPrototypeOf({})"],
    ["getOwnPropertyDescriptor", "Object.getOwnPropertyDescriptor({}, 'a')"],
    ["defineProperty", "Object.defineProperty({}, 'a', {})"],
    ["a literal key", "({})['__proto__']"],
  ])("a reflective read, %s, is refused", (_name, code) => {
    expect(reaching(`export const ORDER = ${code};\n`)).toContain("global#.");
  });

  it.each([
    "__dirname",
    "module",
    "exports",
    "performance",
    "navigator",
    "Atomics",
    "SharedArrayBuffer",
    "localStorage",
  ])("the free name %s is no safe global", (name) => {
    expect(
      reaching(`export const ORDER = typeof ${name} === "undefined" ? 1 : ${name};\n`),
    ).toContain(`global#${name}`);
  });

  it("a variable, a parameter, a label and a property of any name are the project's own", () => {
    const text = [
      "const process = { cwd: () => 1 };",
      "export const ORDER = {",
      "  a: process.cwd(),",
      "  fetch: ((eval: number) => eval)(2),",
      "  b: (() => { outer: for (;;) { break outer; } return 1; })(),",
      "};",
      "",
    ].join("\n");
    expect(reaching(text)).toBe("");
  });
});

describe("the fifth review: a structural allowlist", () => {
  const reaching = (text: string, more: Record<string, string> = {}) =>
    said(analysed({ "eval-suites/data.ts": text, ...more }));

  it.each([
    ["a computed key", '(() => { const k = "constr" + "uctor"; return (() => 1)[k]; })()'],
    ["a variable index", "(() => { const i = 0; return [1][i]; })()"],
    ["a template with a hole", "(() => ({ a: 1 })[`a${1}`])()"],
  ])("an element access with %s is refused", (_name, code) => {
    expect(reaching(`export const ORDER = ${code};\n`)).toContain(
      "an element access with a key that is computed",
    );
  });

  it("an element access with a string or a number written out is fine", () => {
    expect(reaching('export const ORDER = { a: [1, 2][0], b: ({ x: 1 })["x"] };\n')).toBe("");
  });

  it.each([
    ["a reflective name", "const { constructor: F } = {};"],
    ["a reflective name by shorthand", "const { constructor } = {};"],
    ["a reflective name as a string", 'const { "__proto__": P } = {};'],
    ["a reflective name as a computed literal", 'const { ["constructor"]: F } = {};'],
    ["a computed key", 'const k = "constructor"; const { [k]: F } = {};'],
  ])("a destructuring with %s is refused", (_name, code) => {
    const found = reaching(`${code}\nexport const ORDER = 1;\n`);
    expect(found).toMatch(
      /global#\.(constructor|__proto__)|a destructuring with a key that is computed/,
    );
  });

  it.each([
    ["a reflective name", "let F; ({ constructor: F } = {});"],
    ["a reflective shorthand", "let constructor; ({ constructor } = {});"],
    ["a reflective name in a nested pattern", "let F; ({ a: { constructor: F } } = { a: {} });"],
    ["a reflective name in an array pattern", "let F; [{ __proto__: F }] = [{}];"],
    ["a for-of target", "let F; for ({ constructor: F } of [{}]) { void F; }"],
    ["a computed key", 'let F; const k = "x"; ({ [k]: F } = {});'],
  ])("an assignment pattern with %s is refused", (_name, code) => {
    const found = reaching(`${code}\nexport const ORDER = 1;\n`);
    expect(found).toMatch(
      /global#\.(constructor|__proto__)|an assignment pattern with a key that is computed/,
    );
  });

  it("an object literal with a reflective key is told, whatever it is for", () => {
    expect(
      reaching("export const ORDER = { constructor: 1, a: { __proto__: null } };\n"),
    ).toContain("global#.");
  });

  it("an instantiation expression of a global is a value, not a type", () => {
    expect(reaching("const F = Function<string>;\nexport const ORDER = F;\n")).toContain(
      "global#Function",
    );
  });

  it("a type argument and an implements clause are types", () => {
    const text =
      "interface I { a: 1 }\nclass A implements I { a = 1 as const; }\nexport const ORDER = { a: new A(), b: [] as Array<I> };\n";
    expect(reaching(text)).toBe("");
  });

  it("a script (a file with no import or export) declares no binding of its own: its names are global", () => {
    const found = reaching('import "./script.js";\nexport const ORDER = 1;\n', {
      "eval-suites/script.ts": "const process = { cwd: () => 1 };\nconsole.log(process.cwd());\n",
      "tsconfig.json": JSON.stringify({
        compilerOptions: { ...JSON.parse(TSCONFIG).compilerOptions, moduleDetection: "legacy" },
      }),
    });
    expect(found).toContain("global#process");
  });

  it("import.meta and with are refused", () => {
    expect(reaching("export const ORDER = import.meta.url;\n")).toContain("import.meta");
  });
});
