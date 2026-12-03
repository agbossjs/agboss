import { describe, expect, it } from "vitest";
import { ambientUsesOf } from "../../src/analysis/ambient.js";
import { projectOf } from "./project.js";

const usesIn = (source: string): string[] => {
  const project = projectOf({ "a.ts": source });
  const file = project.sourceFile("a.ts");
  if (file === undefined) throw new Error("no file");
  return ambientUsesOf(project, file).map((use) => `${use.chain}:${use.origin}`);
};

describe("#997: the ambient names code uses are found by the checker, not by spelling", () => {
  it("fetch and Map come from the language's own library; an undeclared process has no declaration at all", () => {
    expect(
      usesIn(
        "export const a = async () => { await fetch('x'); return new Map(); };\nexport const e = process.env.TOKEN;",
      ),
    ).toEqual(["fetch:lib", "Map:lib", "process.env.TOKEN:unresolved"]);
  });

  it("the chain written from the name is told, as far as plain properties go", () => {
    expect(
      usesIn(
        "export const a = () => process.stderr.write('x'); export const b = () => setTimeout(() => 1);",
      ),
    ).toEqual(["process.stderr.write:unresolved", "setTimeout:lib"]);
  });

  it("a local declaration, a parameter, an import and a class member of the same name are not ambient", () => {
    expect(
      usesIn(
        [
          'import { fetch as get } from "./other.js";',
          "const process = { env: 1 };",
          "export const a = (setTimeout: number) => [setTimeout, process.env, get];",
          "export class C { fetch() {} run() { return this.fetch(); } }",
          "export const o = { fetch: 1, process: 2 };",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("a type is not a use; undefined and labels are not names", () => {
    expect(
      usesIn(
        [
          "export type T = Map<string, Promise<number>>;",
          "export const a = (x: Array<string>): number | undefined => { loop: for (;;) { break loop; } return undefined; };",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("what a class extends is a value", () => {
    expect(usesIn("export class E extends Map<string, number> {}")).toEqual(["Map:lib"]);
  });

  it("a name from an installed @types package is told apart from the language's own", () => {
    const project = projectOf({
      "node_modules/@types/fake/index.d.ts": "declare const fakeGlobal: { run(): void };",
      "tsconfig.json": JSON.stringify({
        compilerOptions: { types: ["fake"], target: "ES2022", module: "NodeNext" },
      }),
      "a.ts": "export const a = () => fakeGlobal.run();",
    });
    const file = project.sourceFile("a.ts");

    expect(
      file === undefined
        ? []
        : ambientUsesOf(project, file).map((use) => `${use.chain}:${use.origin}`),
    ).toEqual(["fakeGlobal.run:types"]);
  });
});
