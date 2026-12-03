import { describe, expect, it } from "vitest";
import {
  closureOfStatement,
  declarationNamed,
  normalizedClosureText,
} from "../../src/analysis/closure.js";
import { projectOf } from "./project.js";

function textOf(files: Record<string, string>, name = "Root"): string {
  const project = projectOf(files);
  const statement = declarationNamed(project, Object.keys(files)[0] ?? "", name);
  if (statement === undefined) throw new Error(`no ${name}`);
  return normalizedClosureText(closureOfStatement(project, statement));
}

const ROOT =
  'import { one, two } from "./helpers.js";\nexport class Root { run() { return [one(), two()]; } }';

describe("S-a (decision 80): the text has no place in it", () => {
  const helpers = (order: "ab" | "ba"): string => {
    const one = "export const one = () => 1;";
    const two = "export function two() { return 2; }";
    return order === "ab" ? `${one}\n${two}` : `${two}\n${one}`;
  };

  it("reordering independent top-level helpers changes nothing", () => {
    expect(textOf({ "a.ts": ROOT, "helpers.ts": helpers("ab") })).toBe(
      textOf({ "a.ts": ROOT, "helpers.ts": helpers("ba") }),
    );
  });

  it("moving a helper unchanged to another file, or renaming a file, changes nothing", () => {
    const split = {
      "a.ts":
        'import { one } from "./x/one.js";\nimport { two } from "./y/two.js";\nexport class Root { run() { return [one(), two()]; } }',
      "x/one.ts": "export const one = () => 1;",
      "y/two.ts": "export function two() { return 2; }",
    };
    const other = {
      "a.ts":
        'import { one } from "./p.js";\nimport { two } from "./q.js";\nexport class Root { run() { return [one(), two()]; } }',
      "p.ts": "export const one = () => 1;",
      "q.ts": "export function two() { return 2; }",
    };

    expect(textOf(split)).toBe(textOf({ "a.ts": ROOT, "helpers.ts": helpers("ab") }));
    expect(textOf(other)).toBe(textOf(split));
  });

  it("the text carries no file path, but keeps the specifier of a package", () => {
    const text = textOf({
      "a.ts":
        'import { z } from "zod";\nimport { one } from "./deep/one.js";\nexport class Root { run() { return [z, one()]; } }',
      "deep/one.ts": "export const one = () => 1;",
    });

    expect(text).not.toContain("deep");
    expect(text).not.toContain(".ts");
    expect(text).toContain("external zod#z");
  });

  it("the module fallback is ordered by body, not by place", () => {
    const lazy = (a: string, b: string): Record<string, string> => ({
      "a.ts": 'export class Root { run() { return import("./lazy.js"); } }',
      "lazy.ts": `${a}\n${b}`,
    });
    const one = "export const one = 1;";
    const two = "export const two = 2;";

    expect(textOf(lazy(one, two))).toBe(textOf(lazy(two, one)));
  });

  it("top-level code with side effects keeps its source order; changing a helper still changes the text", () => {
    const withCode = (first: string, second: string): Record<string, string> => ({
      "a.ts": ROOT,
      "helpers.ts": `${helpers("ab")}\n${first}\n${second}`,
    });

    expect(textOf(withCode("a(1);", "b(2);"))).not.toBe(textOf(withCode("b(2);", "a(1);")));
    expect(textOf({ "a.ts": ROOT, "helpers.ts": helpers("ab").replace("=> 1", "=> 9") })).not.toBe(
      textOf({ "a.ts": ROOT, "helpers.ts": helpers("ab") }),
    );
  });
});

describe("S-b (decision 80): barrels are precise, and their top-level code counts", () => {
  const barrelled = (barrel: string): Record<string, string> => ({
    "a.ts": 'import { fmt } from "./barrel.js";\nexport class Root { run() { return fmt(1); } }',
    "barrel.ts": `export { fmt } from "./fmt.js";\nexport { other } from "./other.js";\n${barrel}`,
    "fmt.ts": "export const fmt = (x: number) => x;",
    "other.ts": "export const other = 1;",
  });

  it("an unreferenced export of the barrel is not taken", () => {
    const text = textOf(barrelled(""));

    expect(text).toContain("VariableDeclaration fmt");
    expect(text).not.toContain("VariableDeclaration other");
  });

  it("a top-level statement of a traversed barrel is part of the text, in source order", () => {
    expect(textOf(barrelled("register(1);"))).not.toBe(textOf(barrelled("register(2);")));
    expect(textOf(barrelled("a(); b();"))).not.toBe(textOf(barrelled("b(); a();")));
    expect(textOf(barrelled("register(1);"))).toContain("register");
  });

  it("an `export *` path counts, a barrel not on the path does not", () => {
    const star = (code: string, unrelated: string): Record<string, string> => ({
      "a.ts": 'import { fmt } from "./index.js";\nexport class Root { run() { return fmt(1); } }',
      "index.ts": 'export * from "./inner.js";\nexport * from "./side.js";',
      "inner.ts": `export { fmt } from "./fmt.js";\n${code}`,
      "side.ts": `export const side = 1;\n${unrelated}`,
      "fmt.ts": "export const fmt = (x: number) => x;",
    });

    expect(textOf(star("init(1);", ""))).not.toBe(textOf(star("init(2);", "")));
    expect(textOf(star("", "boot(1);"))).toBe(textOf(star("", "boot(2);")));
  });

  it("whole-module fallback only for what cannot be resolved: a namespace as a value, ns[key], a computed import, a missing target", () => {
    const ns = (use: string): Record<string, string> => ({
      "a.ts": `import * as m from "./m.js";\nexport class Root { run(key: string) { return ${use}; } }`,
      "m.ts": "export const one = 1;\nexport const two = 2;",
    });

    expect(textOf(ns("m"))).toContain("VariableDeclaration two");
    expect(textOf(ns("m[key]"))).toContain("VariableDeclaration two");
    expect(textOf(ns("m.one"))).not.toContain("VariableDeclaration two");
    const broken = textOf({
      "a.ts": 'import { gone } from "./b.js";\nexport class Root { run() { return gone; } }',
      "b.ts": 'export * from "./nowhere.js";\nexport const present = 1;',
    });
    expect(broken).toContain("VariableDeclaration present");
  });
});

describe("S-c (decision 80): what only the type checker reads is not in the text", () => {
  const body = (code: string, head = ""): string =>
    textOf({ "a.ts": `${head}\nexport class Root { ${code} }` });

  it("annotations, `as`, `satisfies`, `!`, generic arguments and parameters, `implements` change nothing", () => {
    const plain = body("run(x, y) { const z = f(x); return [z, y.k]; }");

    expect(
      body(
        "run(x: number, y?: { k: 1 }): string[] { const z: number = f<string>(x as unknown); return [z satisfies number, y!.k]; }",
      ),
    ).toBe(plain);
    expect(
      body("run<T extends object>(x: T, y) { const z = f(<unknown>x); return [z, y.k]; }"),
    ).toBe(plain);
    expect(
      textOf({
        "a.ts": "interface I { a: 1 }\nexport class Root implements I { run() { return 1; } }",
      }),
    ).toBe(textOf({ "a.ts": "export class Root { run() { return 1; } }" }));
  });

  it("type-only imports, interfaces and type aliases are not in the text; their change changes nothing", () => {
    const files = (iface: string, alias: string): Record<string, string> => ({
      "a.ts":
        'import type { I } from "./t.js";\nimport { type A, b } from "./t.js";\nexport class Root { run(i: I, a: A) { return b(i, a); } }',
      "t.ts": `export interface I ${iface}\nexport type A = ${alias};\nexport const b = (...r: unknown[]) => r;`,
    });

    expect(textOf(files("{ a: 1 }", "string"))).toBe(textOf(files("{ b: 2 }", "number")));
    expect(textOf(files("{}", "string"))).not.toContain("InterfaceDeclaration");
    expect(textOf(files("{}", "string"))).not.toContain("TypeAliasDeclaration");
    expect(textOf(files("{}", "string"))).toContain("VariableDeclaration b");
  });

  it("code stays: enums, const enum values, decorators, parameter properties, `extends`, a changed call, `x?.y` chains", () => {
    const withCode = (code: string): string =>
      body(code, 'import { Tool } from "@agboss/core";\nenum E { A = 1 }\nconst enum C { B = 2 }');

    expect(textOf({ "a.ts": "export enum Root { A = 1 }" })).not.toBe(
      textOf({ "a.ts": "export enum Root { A = 2 }" }),
    );
    expect(textOf({ "a.ts": "export const enum Root { A = 1 }" })).not.toBe(
      textOf({ "a.ts": "export const enum Root { A = 2 }" }),
    );
    expect(withCode("@Tool() run() { return 1; }")).not.toBe(withCode("run() { return 1; }"));
    expect(body("constructor(private x: number) {}")).not.toBe(body("constructor(x: number) {}"));
    expect(textOf({ "a.ts": "class B {}\nexport class Root extends B {}" })).not.toBe(
      textOf({ "a.ts": "class B {}\nexport class Root {}" }),
    );
    expect(body("run(x) { return f<number>(x); }")).not.toBe(body("run(x) { return g(x); }"));
    expect(body("run(a) { return (a?.b as unknown).c; }")).not.toBe(
      body("run(a) { return a?.b.c; }"),
    );
    expect(body("run(a: number) { return a ? 1 : 2; }")).not.toBe(
      body("run(a: number) { return a ? 2 : 1; }"),
    );
  });
});
