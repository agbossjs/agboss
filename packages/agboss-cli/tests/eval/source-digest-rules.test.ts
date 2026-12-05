import { describe, expect, it } from "vitest";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, TSCONFIG, sourceProject } from "./source-digest-project.js";

/**
 * #1467, Decision 125: the rules of the grammar one by one — each says what it refuses in its own words, and each of its
 * conditions has a code that is in and a code that is out. A reason is read whole, so a rule that refused for another reason, or
 * said nothing, is a failing assertion.
 */

const CASE = "case:desk-eval-suite/refund-order-7";

const analysed = (files: Readonly<Record<string, string>>) =>
  staticDigestsOf(sourceProject({ ...FILES, ...files }));

/** The reasons the case is deferred for when `data.ts` says `text`. */
const reasonsOf = (
  text: string,
  more: Readonly<Record<string, string>> = {},
): readonly string[] => {
  const found = analysed({ "eval-suites/data.ts": text, ...more });
  expect(found.problems).toEqual([]);
  return found.deferred.get(CASE) ?? [];
};
const value = (code: string) => reasonsOf(`export const ORDER = ${code};\n`);
const METADATA = JSON.stringify({
  compilerOptions: { ...JSON.parse(TSCONFIG).compilerOptions, emitDecoratorMetadata: true },
});
const WITH_METADATA = { "tsconfig.json": METADATA };

describe("variables, functions, heritage and exports say why they are out", () => {
  it("a using declaration", () => {
    expect(
      reasonsOf(
        "const f = () => { using a = { [Symbol.dispose]() {} }; return 1; };\nexport const ORDER = f();\n",
      ).join("\n"),
    ).toContain("a using declaration");
    expect(
      reasonsOf("const f = () => { const a = 1; return a; };\nexport const ORDER = f();\n"),
    ).toEqual([]);
  });

  it("a generator and an overload signature are no function of the subset, a function with a body is", () => {
    expect(reasonsOf("function* g() { yield 1; }\nexport const ORDER = 1;\n").join("\n")).toContain(
      "FunctionDeclaration at eval-suites/data.ts:1:1: a generator or a signature",
    );
    expect(
      reasonsOf(
        "function f(a: number): number;\nfunction f(a: number): number { return a; }\nexport const ORDER = 1;\n",
      ).join("\n"),
    ).toContain("FunctionDeclaration at eval-suites/data.ts:1:1: a generator or a signature");
    expect(reasonsOf("function f(a: number) { return a; }\nexport const ORDER = f(1);\n")).toEqual(
      [],
    );
  });

  it("a base class that is computed is out, one that is named is in", () => {
    expect(
      reasonsOf(
        "class A {}\nconst mix = (b: typeof A) => b;\nclass B extends mix(A) {}\nexport const ORDER = new B();\n",
      ).join("\n"),
    ).toContain(
      "ExpressionWithTypeArguments at eval-suites/data.ts:3:17: a base class that is computed",
    );
    expect(reasonsOf("class A {}\nclass B extends A {}\nexport const ORDER = new B();\n")).toEqual(
      [],
    );
  });

  it("super is called in a class that extends another, in no other place", () => {
    expect(
      reasonsOf(
        "class A { constructor(readonly n = 1) {} }\nclass B extends A { constructor() { super(2); } }\nexport const ORDER = new B();\n",
      ),
    ).toEqual([]);
    const outside = reasonsOf("function f() { return super.x; }\nexport const ORDER = 1;\n").join(
      "\n",
    );
    expect(outside).toContain("SuperKeyword at eval-suites/data.ts:1:");
    expect(outside).toContain(": outside a class");
  });

  it("export = is out, export default is in", () => {
    expect(reasonsOf("export = 1;\n").join("\n")).toContain(
      "ExportAssignment at eval-suites/data.ts:1:1: export =",
    );
    expect(reasonsOf("const a = 1;\nexport default a;\nexport const ORDER = 1;\n")).toEqual([]);
  });
});

describe("a decorator", () => {
  const MESSAGE =
    "a decorator that is not @EvalSuite, @Judge or @Injectable of the framework, called with an object literal";
  const decorated = (decorator: string, body = "{}"): string =>
    [
      'import { Injectable } from "@agboss/core";',
      "function other(_o?: unknown) { return (_c: unknown) => undefined; }",
      decorator,
      `class X ${body}`,
      "export const ORDER = 1;",
      "",
    ].join("\n");

  it.each([
    ["an object literal", '@Injectable({ name: "x" })'],
    ["no argument", "@Injectable()"],
  ])("of the framework, called with %s, on a class is in", (_name, decorator) => {
    expect(reasonsOf(decorated(decorator))).toEqual([]);
  });

  it.each([
    ["a call with two arguments", '@Injectable({ name: "x" }, 1)'],
    ["a call with an argument that is no object literal", '@Injectable("x")'],
    ["a decorator that is no call", "@Injectable"],
    ["a function of the project", "@other({ name: 1 })"],
    ["a computed decorator", "@(other())"],
  ])("%s is out and says what it takes", (_name, decorator) => {
    expect(reasonsOf(decorated(decorator)).join("\n")).toContain(
      `Decorator at eval-suites/data.ts:3:1: ${MESSAGE}`,
    );
  });

  it("on a member is out", () => {
    expect(
      reasonsOf(decorated('@Injectable({ name: "x" })', "{ @other() m() { return 1; } }")).join(
        "\n",
      ),
    ).toContain(`Decorator at eval-suites/data.ts:4:11: ${MESSAGE}`);
  });

  it("of the framework that is not one of the three is a component the walk does not enter", () => {
    const text = [
      'import { Agent } from "@agboss/core";',
      '@Agent({ name: "x-agent" })',
      "class X {}",
      "export const ORDER = 1;",
      "",
    ].join("\n");
    expect(reasonsOf(text)).toEqual([]);
  });
});

describe("a key", () => {
  it("that is written is read as its text, a computed one has none", () => {
    expect(value("{ a: 1, 'b': 2, 3: 4 }")).toEqual([]);
    expect(value("{ [`a`]: 1 }").some((one) => one.includes("reserved key"))).toBe(false);
    expect(value("{ ['constructor']: 1 }").some((one) => one.includes("reserved key"))).toBe(false);
  });

  it.each([
    ["an identifier", "{ constructor: 1 }"],
    ["a string", "{ 'constructor': 1 }"],
    ["a shorthand", "(() => { const constructor = 1; return { constructor }; })()"],
    ["a method", "{ constructor() { return 1; } }"],
    ["a getter", "{ get constructor() { return 1; } }"],
    ["a destructured key", "(() => { const { constructor: F } = {}; return F; })()"],
    ["a destructured string key", "(() => { const { 'constructor': F } = {}; return F; })()"],
  ])("a reserved one as %s says so", (_name, code) => {
    expect(value(code).join("\n")).toContain("constructor is a reserved key");
  });

  it("a class member that is reserved is out, a destructured name that is plain is in", () => {
    expect(
      reasonsOf("class A { prototype = 1; }\nexport const ORDER = new A();\n").join("\n"),
    ).toContain("prototype is a reserved key");
    expect(
      reasonsOf(
        "const f = ({ a, b: c }: { a: number; b: number }) => a + c;\nexport const ORDER = f({ a: 1, b: 2 });\n",
      ),
    ).toEqual([]);
  });
});

describe("emitDecoratorMetadata makes the types of a decorated class values", () => {
  const judgeWith = (body: string) => ({
    ...WITH_METADATA,
    "src/quality.judge.ts": [
      'import { Judge } from "@agboss/core";',
      '@Judge({ name: "quality-judge", threshold: 0.8, prompt: "./quality.prompt.md" })',
      `export class QualityJudge { ${body} }`,
      "",
    ].join("\n"),
  });
  const reasonsOfJudge = (body: string) =>
    analysed(judgeWith(body)).deferred.get("judge:quality-judge")?.join("\n") ?? "";
  const MESSAGE =
    "a type annotation of a decorated class: emitDecoratorMetadata makes it a value at run time";

  it.each([
    ["a typed parameter", "judge(input: number) { return input; }"],
    ["a typed property", "rate: number = 1;"],
    ["a method with a return type", "judge() : number { return 1; }"],
    ["a getter with a type", "get rate(): number { return 1; }"],
    ["a setter with a typed parameter", "set rate(v: number) { void v; }"],
    ["a constructor parameter property", "constructor(readonly rate: number) {}"],
  ])("%s is out", (_name, body) => {
    expect(reasonsOfJudge(body)).toContain(MESSAGE);
  });

  it.each([
    ["members with no type", "judge(input) { return input; }\nrate = 1;"],
    [
      "types that are erased inside a body",
      "judge(input) { const n: number = 1; const f = (x): number => x; return f(n) + (input as number); }",
    ],
  ])("%s are in", (_name, body) => {
    expect(reasonsOfJudge(body)).not.toContain(MESSAGE);
  });

  it("a typed parameter of a function, or of a class that has no decorator, is in", () => {
    const text = [
      "const f = (a: number): number => a;",
      "class Plain { constructor(readonly n: number) {} get twice(): number { return this.n * 2; } rate: number = 1; }",
      "export const ORDER = f(new Plain(1).twice);",
      "",
    ].join("\n");
    expect(reasonsOf(text, WITH_METADATA)).toEqual([]);
  });
});

describe("a name read as a property", () => {
  it("that is private says so", () => {
    expect(
      reasonsOf(
        "class A { #x = 1; get x() { return this.#x; } }\nexport const ORDER = new A().x;\n",
      ).join("\n"),
    ).toMatch(/PropertyAccessExpression at eval-suites\/data\.ts:1:\d+: a private name/);
  });

  it("through a namespace import of the framework is held to the framework's list", () => {
    const head = 'import * as core from "@agboss/core/eval";\n';
    expect(reasonsOf(`${head}export const ORDER = core.runEvalSuite;\n`).join("\n")).toContain(
      "runEvalSuite is not a helper of the framework's public eval API",
    );
    expect(
      reasonsOf(`${head}export const ORDER = core.sameDecision;\n`).some((one) =>
        one.includes("is not a helper of the framework"),
      ),
    ).toBe(false);
  });

  it("of a component says it is a member of one, except through this", () => {
    const files = {
      "src/other.agent.ts": [
        'import { Agent } from "@agboss/core";',
        '@Agent({ name: "other-agent" })',
        "export class Other { run() { return 1; } static LIMIT = 3; }",
        "",
      ].join("\n"),
    };
    const head = 'import { Other } from "../src/other.agent.js";\n';
    expect(reasonsOf(`${head}export const ORDER = Other.LIMIT;\n`, files).join("\n")).toContain(
      "LIMIT is a member of a component: its body is not in the digest",
    );
    expect(
      reasonsOf(`${head}export const ORDER = new Other().run();\n`, files).join("\n"),
    ).toContain("run is a member of a component: its body is not in the digest");
    expect(
      reasonsOf(
        `${head}class Sub extends Other { m() { return this.run(); } }\nexport const ORDER = 1;\n`,
        files,
      ).some((one) => one.includes("run is a member of a component")),
    ).toBe(false);
  });
});

describe("a call, a new, an element, an operator and this say what they refuse", () => {
  it("a call to a method that is none of the three", () => {
    expect(
      reasonsOf(
        "const make = () => { const o = { f: () => 1 }; return o.f(); };\nexport const ORDER = make();\n",
      ),
    ).toEqual([]);
    expect(
      reasonsOf("const o = JSON.parse('{}');\nexport const ORDER = o.run();\n").join("\n"),
    ).toContain(
      "CallExpression at eval-suites/data.ts:2:22: the callee is not an own function, a helper of the framework or a pure method of a built-in",
    );
  });

  it("a method of this that nothing declares is the class's own", () => {
    expect(
      reasonsOf(
        "class A { run() { return this.missing(); } }\nexport const ORDER = new A().run();\n",
      ),
    ).toEqual([]);
  });

  it("a new of a computed class", () => {
    expect(value("new Math.Foo()").join("\n")).toContain(
      "NewExpression at eval-suites/data.ts:1:22: only an own class or a global is made",
    );
  });

  it("an element by a name", () => {
    expect(value("[1][0]")).toEqual([]);
    expect(value("[1]['a']").join("\n")).toContain(
      "ElementAccessExpression at eval-suites/data.ts:1:22: the key is not a written number",
    );
  });

  it("an operator that assigns, one that sequences, a prefix that assigns", () => {
    const f = (body: string) => `(() => { let a = 1; ${body} return a; })()`;
    expect(value(f("a = 2;")).join("\n")).toContain("BinaryExpression at eval-suites/data.ts:1:");
    expect(value(f("a = 2;")).join("\n")).toContain(": an operator that assigns or sequences");
    expect(value(f("++a;")).join("\n")).toContain(": an operator that assigns");
    expect(value(f("--a;")).join("\n")).toContain(": an operator that assigns");
    expect(value("[-1, +1, !1, ~1]")).toEqual([]);
  });

  it("this outside a class", () => {
    expect(reasonsOf("const f = () => this;\nexport const ORDER = f();\n").join("\n")).toContain(
      "ThisKeyword at eval-suites/data.ts:1:17: outside a class",
    );
    expect(
      reasonsOf("function f() { return this; }\nexport const ORDER = f();\n").join("\n"),
    ).toContain(": outside a class");
    // a function declaration has the `this` of its own, whatever the class around it
    expect(
      reasonsOf(
        "class A { m() { function f() { return this; } return f(); } }\nexport const ORDER = new A().m();\n",
      ).join("\n"),
    ).toContain(": outside a class");
    expect(
      reasonsOf(
        "class A { m() { const f = () => this; return f(); } }\nexport const ORDER = new A().m();\n",
      ),
    ).toEqual([]);
  });
});

describe("a kind of syntax no rule lists", () => {
  it("is out whatever stands next to it, and says so", () => {
    expect(value("class {}").join("\n")).toContain(
      "ClassExpression at eval-suites/data.ts:1:22: a kind of syntax outside the declarative subset",
    );
    expect(value("1 + class {}").join("\n")).toContain("ClassExpression at");
    expect(value("class {} + 1").join("\n")).toContain("ClassExpression at");
  });
});
