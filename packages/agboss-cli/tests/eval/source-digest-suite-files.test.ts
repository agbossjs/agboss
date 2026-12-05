import { describe, expect, it } from "vitest";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, SUITE, sourceProject } from "./source-digest-project.js";

/** What a suite file may be (#1467, ADR-0038): the shape, and the words of each way a file is not it. */

const problems = (files: Record<string, string>): [string, string][] => {
  const project = sourceProject({ ...FILES, ...files });
  return staticDigestsOf(project).problems.map((one) => [one.file, one.message]);
};
const FILE = "eval-suites/desk.eval-suite.ts";
const suite = (change: (text: string) => string): [string, string][] =>
  problems({ [FILE]: change(SUITE) });
const exporting = (what: string): string =>
  `the suite file exports ${what}: a suite file exports its @EvalSuite classes and nothing else`;
const EVAL =
  "EvalSuite is used other than as a decorator: the class it makes is not one the digests read";

describe("the shape of a suite file", () => {
  it("the file as the project has it is the shape", () => {
    expect(suite((text) => text)).toEqual([]);
  });

  it.each([
    ["a constant", "export const X = 1;", "a declaration"],
    ["a function", "export function f() {}", "a declaration"],
    ["an enum", "export enum E { A }", "a declaration"],
    ["a namespace", "export namespace N { export const a = 1; }", "a declaration"],
    [
      "a class that is no suite",
      "export class Plain {}",
      "a class that is not an @EvalSuite class",
    ],
    ["an export list", "const y = 1;\nexport { y };", "an export list"],
    ["a re-export", 'export { ORDER } from "./data.js";', "a re-export"],
    ["a star re-export", 'export * from "./data.js";', "a re-export"],
    ["a namespace re-export", 'export * as d from "./data.js";', "a re-export"],
    ["a default expression", "export default 1;", "an export assignment"],
    ["an export equals", "export = 1;", "an export assignment"],
  ])("%s is refused, with its words", (_name, extra, stray) => {
    const found = suite((text) => `${text}\n${extra}\n`);
    expect(found).toContainEqual([FILE, exporting(stray)]);
  });

  it.each([
    ["an empty export list", "export {};"],
    ["a type export", 'export type { ORDER } from "./data.js";'],
    ["an interface", "export interface I { a: 1 }"],
    ["a type alias", "export type T = 1;"],
    ["a function that is not exported", "function help() { return 1; }"],
    ["a constant that is not exported", "const hidden = 1;"],
  ])("%s is no export of a value", (_name, extra) => {
    expect(suite((text) => `${text}\n${extra}\n`)).toEqual([]);
  });

  it("a suite class that is not exported, with its words", () => {
    expect(
      suite((text) => text.replace("export class DeskSuite {}", "class DeskSuite {}")),
    ).toEqual([
      [FILE, "DeskSuite is an @EvalSuite class that is not exported where it is declared"],
    ]);
  });

  it("`export default class` is an export of the suite", () => {
    expect(
      suite((text) =>
        text.replace("export class DeskSuite {}", "export default class DeskSuite {}"),
      ),
    ).toEqual([]);
  });

  it("a file with no suite and a JavaScript file, with their words", () => {
    expect(problems({ "eval-suites/none.eval-suite.ts": "export {};\n" })).toEqual([
      [
        "eval-suites/none.eval-suite.ts",
        "the suite file has no @EvalSuite class: the loader would still run its code",
      ],
    ]);
    for (const extension of ["js", "mjs"])
      expect(problems({ [`eval-suites/plain.eval-suite.${extension}`]: "export {};\n" })).toEqual([
        [
          `eval-suites/plain.eval-suite.${extension}`,
          "the suite file is JavaScript: it is not analysed, so its code cannot be digested",
        ],
      ]);
    expect(problems({ "eval-suites/m.eval-suite.mts": "export {};\n" })).toEqual([
      [
        "eval-suites/m.eval-suite.mts",
        "the suite file has no @EvalSuite class: the loader would still run its code",
      ],
    ]);
  });

  it("a suite of a namespace import is a decorator of the framework", () => {
    const text = SUITE.replace(
      'import { EvalSuite } from "@agboss/core/eval";',
      'import * as core from "@agboss/core/eval";',
    ).replace("@EvalSuite({", "@core.EvalSuite({");
    expect(suite(() => text)).toEqual([]);
    const both = SUITE.replace(
      'import { EvalSuite } from "@agboss/core/eval";',
      'import { EvalSuite } from "@agboss/core/eval";\nimport * as core from "@agboss/core/eval";',
    ).replace("@EvalSuite({", "@core.EvalSuite({");
    expect(suite(() => both)).toEqual([]);
  });

  it.each([
    ["called", 'const L = EvalSuite({ name: "l", cases: [] })(class {});'],
    ["held", "const E = EvalSuite;"],
    ["cast and called", 'const M = (EvalSuite as never)({ name: "m" });'],
    ["a member of another object", "const O = { EvalSuite: 1 }.EvalSuite;"],
    ["a computed member", 'const C = ({ EvalSuite: 1 } as never)["EvalSuite"];'],
    [
      "a member of a namespace, not as a decorator",
      'import * as core from "@agboss/core/eval";\nconst N = core.EvalSuite;',
    ],
    [
      "an element of a namespace",
      'import * as core from "@agboss/core/eval";\nconst N = core["EvalSuite"];',
    ],
  ])("EvalSuite %s is refused, with its words", (_name, extra) => {
    const head = extra.startsWith("import") ? `${extra.split("\n")[0] ?? ""}\n` : "";
    const body = extra.startsWith("import") ? (extra.split("\n")[1] ?? "") : extra;
    expect(suite((text) => `${head}${text}\n${body}\n`)).toContainEqual([FILE, EVAL]);
  });

  it("another name for EvalSuite, and the word as a member name of something else, are told apart", () => {
    const renamed = SUITE.replace("{ EvalSuite }", "{ EvalSuite as ES }").replace(
      "@EvalSuite({",
      "@ES({",
    );
    expect(suite(() => renamed)).toEqual([]);
    expect(suite(() => `${renamed}\nconst held = ES;\n`)).toContainEqual([FILE, EVAL]);
    expect(suite((text) => `${text}\nconst x = { a: 1 };\nconst y = x.a;\n`)).toEqual([]);
  });

  it("a suite class of a file that is no suite file is told", () => {
    const found = problems({
      "eval-suites/data.ts":
        'import { EvalSuite } from "@agboss/core/eval";\n@EvalSuite({ name: "h", cases: [] })\nexport class H {}\nexport const ORDER = 1;\n',
    });
    expect(found).toContainEqual([
      "eval-suites/data.ts",
      "H is an @EvalSuite class outside the suite files: no suite digest covers it",
    ]);
  });
});
