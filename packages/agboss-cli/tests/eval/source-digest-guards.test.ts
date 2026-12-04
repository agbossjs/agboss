import { describe, expect, it } from "vitest";
import { compareText } from "../../src/analysis/closure-text.js";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, SUITE, TSCONFIG, sourceProject } from "./source-digest-project.js";

/**
 * What a closure of a sourced item may reach and use (#1467): each name of the allowlist of globals, each reflective name, each
 * place a component's name may stand, each way an import is resolved, one by one.
 */

const analysed = (files: Readonly<Record<string, string>> = {}) => {
  const project = sourceProject({ ...FILES, ...files });
  return { project, ...staticDigestsOf(project) };
};
const said = (found: ReturnType<typeof analysed>): string =>
  found.problems.map((one) => one.message).join("\n");
/** What a helper file says of itself: the problems of a closure that reads `data.ts`. */
const data = (text: string, more: Record<string, string> = {}): string =>
  said(analysed({ "eval-suites/data.ts": text, ...more }));
const value = (code: string): string => data(`export const ORDER = ${code};\n`);

describe("the allowlist of globals", () => {
  it.each([
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "importScripts",
    "Worker",
    "SharedWorker",
    "WebAssembly",
    "Reflect",
    "eval",
    "process",
    "Deno",
    "Bun",
    "require",
    "Function",
    "__dirname",
    "module",
    "performance",
  ])("%s is no safe global", (name) => {
    expect(value(`[${name}]`)).toContain(`global#${name}`);
  });

  it.each([
    "undefined",
    "NaN",
    "Infinity",
    "Array",
    "Object",
    "JSON",
    "Math",
    "Date",
    "Number",
    "String",
    "Boolean",
    "Symbol",
    "BigInt",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "WeakRef",
    "Promise",
    "Proxy",
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "ReferenceError",
    "EvalError",
    "URIError",
    "AggregateError",
    "RegExp",
    "Intl",
    "ArrayBuffer",
    "DataView",
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
    "Buffer",
    "console",
    "structuredClone",
    "URL",
    "URLSearchParams",
    "TextEncoder",
    "TextDecoder",
    "AbortController",
    "AbortSignal",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "queueMicrotask",
    "isNaN",
    "isFinite",
    "parseInt",
    "parseFloat",
    "encodeURIComponent",
    "decodeURIComponent",
    "encodeURI",
    "decodeURI",
  ])("%s is a safe global, bare and as a property of a global object", (name) => {
    expect(value(`[${name}]`)).not.toContain("global#");
    for (const holder of ["globalThis", "global", "window", "self"])
      expect(value(`[${holder}.${name}]`)).not.toContain(`global#${holder}`);
  });

  it.each(["globalThis", "global", "window", "self"])(
    "%s bare, with a property not listed, or by a computed key is unvouched",
    (holder) => {
      expect(value(`[${holder}]`)).toContain(`global#${holder}`);
      expect(value(`[${holder}.fetch]`)).toContain(`global#${holder}`);
      expect(value(`[${holder}.location]`)).toContain(`global#${holder}`);
    },
  );

  it("the words of the refusal", () => {
    expect(value("[process]")).toBe(
      "desk-eval-suite: ambient-io: the code reaches global#process, which reads a file or the network: what it reads is not in the digest",
    );
  });

  it("a name is not a variable where it is a member, a label or a declared name", () => {
    const text = [
      "class A { process() { return 1; } fetch = 2; Reflect = 3; }",
      "const o = { process: 1, Reflect: 2, eval: 3, Function: 4 };",
      "const { process: p, Worker: w } = o as never;",
      "function eval2(Function: number) { return Function; }",
      "const fetch = (x: string) => x;",
      "export const ORDER = [new A().process(), o.process, o.Reflect, p, w, eval2(1), fetch('a')];",
      "outer: for (;;) { break outer; }",
      "",
    ].join("\n");
    expect(data(text)).toBe("");
  });

  it("a shorthand property is a use of the name", () => {
    expect(data("const process = 1;\nexport const ORDER = { process };\n")).toBe("");
    expect(data("export const ORDER = { process };\n")).toContain("global#process");
  });

  it("a type names no global: erased, it runs nothing", () => {
    const text =
      "type T = Worker | typeof process;\nexport const ORDER: T | undefined = undefined;\n";
    expect(data(text)).toBe("");
  });

  it("a name an import brings is the import's, a module of its own", () => {
    expect(
      data('import { Worker } from "./other.js";\nexport const ORDER = Worker;\n', {
        "eval-suites/other.ts": "export const Worker = 1;\n",
      }),
    ).toBe("");
  });

  it("a declaration that binds nothing at run time does not make a name the project's own", () => {
    for (const text of [
      "declare const fetch: unknown;\nexport const ORDER = fetch;\n",
      "declare function fetch(): unknown;\nexport const ORDER = fetch;\n",
      "interface Worker { a: 1 }\nexport const ORDER = Worker;\n",
      "type Worker = { a: 1 };\nexport const ORDER = Worker;\n",
      "declare namespace process { const a: 1 }\nexport const ORDER = process;\n",
      "declare global { var process: unknown }\nexport const ORDER = process;\n",
      "function fetch(): unknown;\nexport const ORDER = fetch;\n",
    ])
      expect(data(text)).toContain("global#");
    expect(data("function fetch() { return 1; }\nexport const ORDER = fetch;\n")).toBe("");
    expect(data("class Worker {}\nexport const ORDER = Worker;\n")).toBe("");
    expect(data("const f = (process: number) => process;\nexport const ORDER = f;\n")).toBe("");
  });

  it("require is a direct call alone", () => {
    expect(value('require("node:path").join("a")')).toBe("");
    expect(value('require.resolve("node:path")')).toContain("global#require");
    expect(value("[require]")).toContain("global#require");
  });

  it("a name that a function of another name declares, and a call of a global, are told apart", () => {
    expect(value('Function("x")')).toContain("global#Function");
    expect(value('new Function("x")')).toContain("global#Function");
    expect(value("(() => { const x: Function = () => 1; return x; })()")).toBe("");
  });
});

describe("reflection", () => {
  const names = [
    "constructor",
    "__proto__",
    "getPrototypeOf",
    "setPrototypeOf",
    "getOwnPropertyDescriptor",
    "getOwnPropertyDescriptors",
    "defineProperty",
    "defineProperties",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
  ];

  it.each(names)("a read of %s, however it is written, is unvouched", (name) => {
    const told = `global#.${name}`;
    expect(value(`({} as never as { ${name}: unknown }).${name}`)).toContain(told);
    expect(value(`({})["${name}"]`)).toContain(told);
    expect(data(`const { ${name} } = {} as never;\nexport const ORDER = 1;\n`)).toContain(told);
    expect(data(`const { ${name}: v } = {} as never;\nexport const ORDER = v;\n`)).toContain(told);
    expect(data(`const { ["${name}"]: v } = {} as never;\nexport const ORDER = v;\n`)).toContain(
      told,
    );
    expect(data(`let v;\n({ ${name}: v } = {} as never);\nexport const ORDER = v;\n`)).toContain(
      told,
    );
    expect(
      data(
        `let ${name === "constructor" ? "c" : "v"};\n({ ${name} } = {} as never);\nexport const ORDER = 1;\n`,
      ),
    ).toContain(told);
  });

  it("a name that is not reflective is read freely, and an object that is no target reads nothing", () => {
    expect(value("({ a: 1 }).a")).toBe("");
    expect(value("({ a: 1 })['a']")).toBe("");
    expect(data("const { a } = { a: 1 };\nexport const ORDER = a;\n")).toBe("");
    expect(data("let v;\n({ a: v } = { a: 1 });\nexport const ORDER = v;\n")).toBe("");
    expect(
      value(
        "{ constructor: 1 }.constructor ? 1 : 2".replace(
          "{ constructor: 1 }.constructor",
          "({ ok: 1 }).ok",
        ),
      ),
    ).toBe("");
    // fail closed: a literal with a reflective key may be a pattern
    expect(value("({ constructor: 1 })")).toContain("global#.constructor");
  });

  it("an assignment target is told wherever it stands: a nested pattern, a list, a for-of, a for-in, parentheses, a spread", () => {
    for (const code of [
      "let F;\n({ a: { constructor: F } } = { a: {} } as never);",
      "let F;\n[{ constructor: F }] = [{}] as never;",
      "let F;\nfor ({ constructor: F } of [{}] as never[]) { void F; }",
      "let F;\nfor ({ constructor: F } in { a: 1 } as never) { void F; }",
      "let F;\n(({ constructor: F } = {} as never));",
      "let F;\n({ ...{ constructor: F } } = {} as never);",
    ])
      expect(data(`${code}\nexport const ORDER = 1;\n`)).toContain("global#.constructor");
    expect(data("let o = 1;\no += 1;\nexport const ORDER = { a: o };\n")).toBe("");
    for (const wrapped of [
      "({ constructor: F } as never)",
      "({ constructor: F } satisfies object)",
      "({ constructor: F })!",
      "(<never>{ constructor: F })",
    ])
      expect(data(`let F;\n${wrapped} = {} as never;\nexport const ORDER = 1;\n`)).toContain(
        "global#.constructor",
      );
    expect(data("let o;\no = { a: 1 };\nexport const ORDER = o;\n")).toBe("");
  });
});

describe("the forms of syntax that are not vouched for", () => {
  it("an element access by a key that is not written out; a string, a number, a template with no hole is", () => {
    for (const key of ["k", "1 + 1", "`a${1}`", "f()"])
      expect(
        data(
          `const k = "a"; const f = () => "a";\nexport const ORDER = ({ a: 1 } as never)[${key}];\n`,
        ),
      ).toContain(
        "an element access with a key that is computed: the name it reads is not in the text",
      );
    for (const key of ['"a"', "0", "`a`"]) expect(value(`[1][${key}]`)).toBe("");
  });

  it("a computed key in a destructuring or an assignment pattern is told; a written-out one is not", () => {
    expect(
      data('const k = "a";\nconst { [k]: v } = { a: 1 };\nexport const ORDER = v;\n'),
    ).toContain(
      "a destructuring with a key that is computed: the name it reads is not in the text",
    );
    expect(
      data('const k = "a";\nlet v;\n({ [k]: v } = { a: 1 });\nexport const ORDER = v;\n'),
    ).toContain(
      "an assignment pattern with a key that is computed: the name it reads is not in the text",
    );
    expect(
      data('const { ["a"]: v, [1]: w } = { a: 1, 1: 2 };\nexport const ORDER = [v, w];\n'),
    ).toBe("");
    expect(data('const k = "a";\nexport const ORDER = { [k]: 1 };\n')).toBe("");
    expect(data('const k = "a";\nlet o = {};\no = { [k]: 1 };\nexport const ORDER = o;\n')).toBe(
      "",
    );
  });

  it("import.meta and with", () => {
    expect(value("import.meta.url")).toContain(
      "import.meta: it says where the file is, not what it holds",
    );
    expect(value("(() => { with ({ a: 1 }) { return 1; } })()")).toContain(
      "a with statement: it rebinds every name that follows",
    );
  });

  it("an instantiation expression of a global is a value; a type argument and an implements clause are types", () => {
    expect(data("const F = Function<string>;\nexport const ORDER = F;\n")).toContain(
      "global#Function",
    );
    expect(
      data(
        "interface I { a: 1 }\nclass A implements I { a = 1 as const; }\nexport const ORDER = { a: new A(), b: [] as Array<I> };\n",
      ),
    ).toBe("");
    expect(data("class B {}\nclass A extends B {}\nexport const ORDER = new A();\n")).toBe("");
    expect(data("class A extends Function {}\nexport const ORDER = A;\n")).toContain(
      "global#Function",
    );
  });
});

describe("where a component's name may stand", () => {
  const tool = [
    'import { Tool } from "@agboss/core";',
    '@Tool({ name: "refund" })',
    "export class RefundTool { static v() { return 1; } }",
    "",
  ].join("\n");
  const suite = (replace: string, head = ""): Record<string, string> => ({
    "src/refund.tool.ts": tool,
    "eval-suites/desk.eval-suite.ts": `${head}${SUITE.replace(
      "import { QualityJudge }",
      'import { RefundTool } from "../src/refund.tool.js";\nimport { QualityJudge }',
    ).replace('expected: { status: "finished" }', replace)}`,
  });
  const told = (replace: string, head = ""): string => said(analysed(suite(replace, head)));
  const NAME = "RefundTool is a component used as more than a name";

  it("each slot of a case or a suite takes a bare class", () => {
    for (const slot of [
      "start",
      "finish",
      "target",
      "agent",
      "tool",
      "server",
      "rag",
      "route",
      "modelProvider",
    ])
      expect(told(`${slot}: RefundTool`)).not.toContain(NAME);
    for (const slot of ["judges", "forbidden"]) {
      expect(told(`${slot}: [RefundTool]`)).not.toContain(NAME);
      expect(told(`${slot}: RefundTool`)).not.toContain(NAME);
    }
  });

  it("a list in a slot that is no list slot, a property of another name, and a bare class in no property are refused", () => {
    expect(told("agent: [RefundTool]")).toContain(NAME);
    expect(told("other: RefundTool")).toContain(NAME);
    expect(told("expected: RefundTool".replace("expected: ", "x: [") + "]")).toContain(NAME);
    expect(told("agent: RefundTool.v()")).toContain(NAME);
  });

  it("casts around the name are no matter", () => {
    expect(told("agent: (RefundTool)")).not.toContain(NAME);
    expect(told("agent: RefundTool as never")).not.toContain(NAME);
    expect(told("agent: RefundTool satisfies unknown")).not.toContain(NAME);
    expect(told("agent: RefundTool!")).not.toContain(NAME);
    expect(told("judges: [(RefundTool as never)]")).not.toContain(NAME);
  });

  it("a shorthand property is a slot by its name", () => {
    const head = 'import { RefundTool as agent } from "../src/refund.tool.js";\n';
    expect(told("agent", head)).not.toContain(NAME.replace("RefundTool", "agent"));
    expect(told("agent: agent")).not.toContain(NAME);
  });

  it("an argument of a helper of the framework, in a place of a suite; of another function, a list of them, or out of place, is refused", () => {
    const head =
      'import { toolCall } from "@agboss/core/eval";\nimport { build } from "./data.js";\n';
    expect(told("tools: { required: [toolCall(RefundTool, {})] }", head)).not.toContain(NAME);
    expect(told("tools: { required: [build(RefundTool)] }", head)).toContain(NAME);
    expect(told("tools: { required: [toolCall([RefundTool], {})] }", head)).toContain(NAME);
    expect(told("x: toolCall(RefundTool, {}).tool", head)).not.toContain(
      "toolCall(RefundTool, {}).tool",
    );
    expect(
      said(
        analysed({
          ...suite("x: 1"),
          "eval-suites/data.ts":
            'import { toolCall } from "@agboss/core/eval";\nimport { RefundTool } from "../src/refund.tool.js";\nexport const held = toolCall(RefundTool, {});\nexport const build = (x: unknown) => x;\n',
        }),
      ),
    ).toContain(NAME);
  });

  it("a slot of an object that is in no suite or judge decorator is no slot", () => {
    const helper =
      'import { RefundTool } from "../src/refund.tool.js";\nexport const holder = { agent: RefundTool };\nexport const list = { judges: [RefundTool] };\n';
    const found = said(analysed({ ...suite("x: 1"), "eval-suites/data.ts": helper }));
    expect(found.split(NAME).length - 1).toBeGreaterThanOrEqual(1);
    const inJudge = said(
      analysed({
        "src/refund.tool.ts": tool,
        "src/quality.judge.ts": `import { RefundTool } from "./refund.tool.js";\n${(FILES["src/quality.judge.ts"] ?? "").replace("threshold: 0.8,", "threshold: 0.8, agent: RefundTool,")}`,
      }),
    );
    expect(inJudge).not.toContain(NAME);
    const other = said(
      analysed({
        "src/refund.tool.ts": tool,
        "eval-suites/data.ts": `import { Injectable } from "@agboss/core";\nimport { RefundTool } from "../src/refund.tool.js";\n@Injectable({ agent: RefundTool })\nexport class S {}\n`,
        "eval-suites/desk.eval-suite.ts": SUITE.replace("{ ORDER }", "{ ORDER, S }").replace(
          "start: DeskStart,",
          "start: DeskStart,\n  sandbox: [S],",
        ),
      }),
    );
    expect(other).toContain(NAME);
  });

  it("is told once, with the file, and the member's own name is not another use", () => {
    const found = analysed(suite("check: () => RefundTool.v()"));
    expect(found.problems.map((one) => [one.file, one.message])).toEqual([
      [
        "eval-suites/desk.eval-suite.ts",
        "desk-eval-suite: eval-suites/desk.eval-suite.ts: RefundTool is a component used as more than a name (a member of it, a call, a value): its body is not in the digest, so what the code does with it cannot be vouched for",
      ],
    ]);
  });

  it("a type, an import and an export of a component are no use", () => {
    expect(
      told("agent: RefundTool", 'export { RefundTool as Again } from "../src/refund.tool.js";\n'),
    ).not.toContain(NAME);
    expect(told("check: (x: RefundTool) => x")).not.toContain(NAME);
    expect(told("check: (x: typeof RefundTool) => x")).not.toContain(NAME);
  });

  it("a stub is followed in full, whatever else it is: one decorator that is followed is enough", () => {
    const stub = (body: string) =>
      `import { Injectable, Tool } from "@agboss/core";\n@Tool({ name: "s" })\n@Injectable()\nexport class Stub { run() { return ${body}; } }\n`;
    const files = (body: string) => ({
      "src/stub.ts": stub(body),
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "import { QualityJudge }",
        'import { Stub } from "../src/stub.js";\nimport { QualityJudge }',
      ).replace("  runs: 1,", "  runs: 1,\n  sandbox: [Stub],"),
    });
    expect(analysed(files("1")).items.get("suite-policy:desk-eval-suite")).not.toBe(
      analysed(files("2")).items.get("suite-policy:desk-eval-suite"),
    );
  });
});

describe("how an import is resolved", () => {
  const suiteImporting = (specifier: string): Record<string, string> => ({
    "eval-suites/desk.eval-suite.ts": SUITE.replace('"./data.js"', `"${specifier}"`),
  });
  const config = (extra: object): string =>
    JSON.stringify({ compilerOptions: { ...JSON.parse(TSCONFIG).compilerOptions, ...extra } });
  const IMPORTS =
    "is resolved through an imports map the runtime may read with other conditions than the compiler";
  const imports = (map: unknown, raw?: string): string =>
    said(
      analysed({
        ...suiteImporting("#order"),
        "package.json": raw ?? JSON.stringify({ name: "desk", imports: { "#order": map } }),
      }),
    );

  it("a nested package.json is refused, with its words", () => {
    expect(said(analysed({ "eval-suites/package.json": "{}" }))).toContain(
      "desk-eval-suite: eval-suites/desk.eval-suite.ts: a package.json of its own scopes this file: the compiler and the runtime read its imports and exports differently",
    );
    expect(said(analysed({ "src/package.json": "{}" }))).toBe("");
  });

  it("an imports map: the conditions both read, and nothing else", () => {
    for (const key of ["default", "import", "node", "require"])
      expect(imports({ [key]: "./eval-suites/data.ts" })).not.toContain(IMPORTS);
    expect(imports("./eval-suites/data.ts")).not.toContain(IMPORTS);
    expect(imports({ ".": "./eval-suites/data.ts" })).not.toContain(IMPORTS);
    for (const key of ["types", "browser", "development", "custom", "module", "deno"])
      expect(imports({ node: "./eval-suites/data.ts", [key]: "./eval-suites/data.ts" })).toContain(
        `#order ${IMPORTS}`,
      );
    expect(imports({ node: { custom: "./eval-suites/data.ts" } })).toContain(IMPORTS);
  });

  it("a package.json that is no JSON, and one with no imports", () => {
    expect(imports(undefined, "{broken")).toContain(IMPORTS);
    expect(
      said(analysed({ ...suiteImporting("#order"), "package.json": '{"name":"desk"}' })),
    ).not.toContain(IMPORTS);
  });

  it("a # import in a file whose imports are only types is not asked", () => {
    const found = said(
      analysed({
        "eval-suites/data.ts": 'import type { X } from "#order";\nexport const ORDER = 1;\n',
        "package.json": '{"imports":{"#order":{"types":"./x.ts"}}}',
      }),
    );
    expect(found).not.toContain(IMPORTS);
  });

  it("a URL specifier, any scheme but node:", () => {
    for (const url of [
      "https://example.com/x.js",
      "file:///tmp/x.js",
      "data:text/javascript,1",
      "npm:left-pad",
    ])
      expect(said(analysed(suiteImporting(url)))).toContain(
        `${url} is a URL: it is not a file of the project`,
      );
    expect(
      said(
        analysed({
          "eval-suites/data.ts":
            'import { join } from "node:path";\nexport const ORDER = join("a");\n',
        }),
      ),
    ).toBe("");
    expect(
      said(
        analysed({
          "eval-suites/data.ts": 'import { z } from "@scope/pkg";\nexport const ORDER = z;\n',
        }),
      ),
    ).not.toContain("URL");
  });

  it("a path import that is no TypeScript file of the project", () => {
    expect(said(analysed(suiteImporting("./only.js")))).toContain(
      "./only.js is not a TypeScript file of the project (a JavaScript file, a file outside the project's root): its code is not digested",
    );
    expect(said(analysed(suiteImporting("/only.js")))).toContain(
      "/only.js is not a TypeScript file",
    );
    expect(said(analysed(suiteImporting("../../outside.js")))).toContain(
      "is not a TypeScript file",
    );
    expect(
      said(
        analysed({
          "eval-suites/data.ts":
            'import type { X } from "./nothing.js";\nexport const ORDER = 1;\n',
        }),
      ),
    ).not.toContain("nothing.js");
  });

  it("a bare name that lands in the project, and a # name that is not that", () => {
    expect(
      said(
        analysed({
          ...suiteImporting("data"),
          "tsconfig.json": config({ baseUrl: "./eval-suites" }),
        }),
      ),
    ).toContain(
      "data is not a path but lands in the project's own source: the runtime resolves it from node_modules or an exports map",
    );
    expect(
      said(
        analysed({
          ...suiteImporting("#order"),
          "package.json": '{"name":"desk","imports":{"#order":"./eval-suites/data.ts"}}',
        }),
      ),
    ).not.toContain("lands in the project");
  });

  it("a JavaScript file beside the TypeScript a specifier names, by each extension; the JavaScript alone, with allowJs, is the target", () => {
    const beside = (extension: string, source: string): string => {
      const project = sourceProject({
        ...FILES,
        "eval-suites/data.ts": "export const ORDER = 1;\n",
        [`eval-suites/data.${source}`]: "export const ORDER = 1;\n",
        [`eval-suites/data.${extension}`]: "export const ORDER = 1;\n",
        "eval-suites/desk.eval-suite.ts": SUITE.replace('"./data.js"', `"./data.${extension}"`),
      });
      return staticDigestsOf(project)
        .problems.map((one) => one.message)
        .join("\n");
    };
    expect(beside("js", "ts")).toContain(
      "./data.js names a JavaScript file that stands beside the TypeScript source it resolves to",
    );
    expect(beside("mjs", "mts")).toContain("./data.mjs names a JavaScript file that stands beside");
    expect(beside("cjs", "cts")).toContain("./data.cjs names a JavaScript file that stands beside");
    const allowJs = analysed({
      ...suiteImporting("./only.js"),
      "tsconfig.json": config({ allowJs: true }),
      "eval-suites/only.js": "export const ORDER = 1;\n",
    });
    expect(said(allowJs)).not.toContain("stands beside");
  });

  it("a script that names a TypeScript file by its own extension is not a JavaScript file beside it", () => {
    expect(
      said(
        analysed({
          "eval-suites/desk.eval-suite.ts": SUITE.replace('"./data.js"', '"./data.ts"'),
          "tsconfig.json": config({ allowImportingTsExtensions: true }),
        }),
      ),
    ).not.toContain("stands beside");
  });
});

describe("tsconfig options that change a resolution", () => {
  const withOption = (extra: object) =>
    analysed({
      "tsconfig.json": JSON.stringify({
        compilerOptions: { ...JSON.parse(TSCONFIG).compilerOptions, ...extra },
      }),
    });
  it.each([
    ["paths", { paths: { "@x/*": ["./*"] } }],
    ["baseUrl", { baseUrl: "." }],
    ["moduleSuffixes", { moduleSuffixes: [""] }],
    ["customConditions", { customConditions: ["x"] }],
    ["rootDirs", { rootDirs: ["."] }],
  ])("%s, with its words", (option, extra) => {
    expect(withOption(extra).problems.filter((one) => one.file === "tsconfig.json")).toEqual([
      {
        file: "tsconfig.json",
        message: `${option} changes how imports resolve: the runtime is not assumed to resolve them the same way, so the closure is not vouched for`,
      },
    ]);
  });

  it("no such option is no problem", () => {
    expect(withOption({}).problems).toEqual([]);
  });
});

describe("the loading of a module", () => {
  const evil = (n: number) => ({
    "eval-suites/evil.ts": `export const u = console.log("a${String(n)}");\nexport default 1;\n`,
  });
  const moved = (head: string): boolean => {
    const digestOf = (n: number) =>
      analysed({
        "eval-suites/data.ts": `${head}\nexport const ORDER = 1;\n`,
        ...evil(n),
      }).items.get("case:desk-eval-suite/refund-order-7");
    return digestOf(1) !== digestOf(2);
  };

  it("an import whose names nothing uses as a value, in each form, loads its module", () => {
    expect(moved('import { u } from "./evil.js";')).toBe(true);
    expect(moved('import d from "./evil.js";')).toBe(true);
    expect(moved('import * as e from "./evil.js";')).toBe(true);
    expect(moved('import d, { u } from "./evil.js";')).toBe(true);
    expect(moved('import { type u } from "./evil.js";')).toBe(true);
    expect(moved('import "./evil.js";')).toBe(true);
    expect(moved('export { u } from "./evil.js";')).toBe(true);
    expect(moved('export * from "./evil.js";')).toBe(true);
    expect(moved('export * as e from "./evil.js";')).toBe(true);
    expect(moved('import e = require("./evil.js");')).toBe(true);
  });

  it("an import that is a type alone, and an export of a type, load nothing", () => {
    expect(moved('import type { u } from "./evil.js";')).toBe(false);
    expect(moved('import type d from "./evil.js";')).toBe(false);
    expect(moved('import type * as e from "./evil.js";')).toBe(false);
    expect(moved('export type { u } from "./evil.js";')).toBe(false);
    expect(moved('export type * from "./evil.js";')).toBe(false);
    expect(moved('import type e = require("./evil.js");')).toBe(false);
    expect(moved("export {};")).toBe(false);
  });

  it("an import used as a value is followed by what uses it, whole", () => {
    expect(moved('import { u } from "./evil.js";\nexport const used = u;')).toBe(true);
  });

  it("a side-effect import is an external of the closure, with its name", () => {
    expect(data('import "node:fs";\nexport const ORDER = 1;\n')).toContain("fs#(side-effect)");
    expect(data('export { x } from "node:fs";\nexport const ORDER = 1;\n')).toContain("fs#");
  });

  it("a declaration with no code, an empty statement, and an ambient one are not entered", () => {
    expect(
      data(
        "declare const a: number;\ninterface I { a: 1 }\ntype T = 1;\n;\nexport const ORDER = 1;\n",
      ),
    ).toBe("");
  });

  it("the place of a function in a file is no part of the text; the order of what runs is", () => {
    const digestOf = (text: string) =>
      analysed({ "eval-suites/data.ts": text }).items.get("case:desk-eval-suite/refund-order-7");
    const fns = (first: string, second: string) =>
      `function ${first}() { return 1; }\nfunction ${second}() { return 2; }\nexport const ORDER = [a(), b()];\n`;
    expect(digestOf(fns("a", "b"))).toBe(
      digestOf(
        fns("a", "b").replace(
          /function a[^\n]*\nfunction b[^\n]*\n/,
          "function b() { return 2; }\nfunction a() { return 1; }\n",
        ),
      ),
    );
    const consts = (first: string, second: string) =>
      `const x = ${first};\nconst y = ${second};\nexport const ORDER = [x, y];\n`;
    expect(
      digestOf(
        consts("f()", "g()").replace("const x", "const f = () => 1; const g = () => 2;\nconst x"),
      ),
    ).not.toBe(
      digestOf(
        consts("g()", "f()").replace("const x", "const f = () => 1; const g = () => 2;\nconst x"),
      ),
    );
  });

  it("a component of the same file as a helper is no item of the closure it is not referenced by", () => {
    const found = analysed({
      "eval-suites/data.ts":
        'import { Judge } from "@agboss/core";\n@Judge({ name: "unused-judge", threshold: 1, prompt: "./x.md" })\nexport class Unused {}\nexport const ORDER = 1;\n',
    });
    expect(found.items.has("judge:unused-judge")).toBe(false);
  });
});

describe("the order of two texts", () => {
  it("by code unit: before, after, the same", () => {
    expect(compareText("a", "b")).toBe(-1);
    expect(compareText("b", "a")).toBe(1);
    expect(compareText("a", "a")).toBe(0);
    expect(compareText("B", "a")).toBe(-1);
    expect(compareText("", "a")).toBe(-1);
  });
});
