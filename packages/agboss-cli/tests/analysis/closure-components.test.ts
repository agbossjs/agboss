import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  componentsOf,
  frameworkBaseOf,
  frameworkCalleeName,
  frameworkDecoratorName,
  frameworkImportOf,
  isFramework,
} from "../../src/analysis/components.js";
import { projectOf, defined } from "./project.js";

/** #997, #1459, #1467: what a file imports from the framework tells what a decorator, a base class and a callee are. */

const fileOf = (text: string): ts.SourceFile =>
  ts.createSourceFile("a.ts", text, ts.ScriptTarget.ES2022, true);
const classOf = (file: ts.SourceFile, name: string): ts.ClassDeclaration =>
  defined(
    file.statements.find(
      (one): one is ts.ClassDeclaration => ts.isClassDeclaration(one) && one.name?.text === name,
    ),
  );

describe("isFramework", () => {
  it.each([
    ["@agboss/core", true],
    ["@agboss/core/eval", true],
    ["@agboss/core/dto", true],
    ["@agboss/cli", false],
    ["@agboss/corex", false],
    ["@agboss/core-x/eval", false],
    ["agboss/core", false],
    ["", false],
  ])("%s is %s", (specifier, expected) => {
    expect(isFramework(specifier)).toBe(expected);
  });
});

describe("frameworkBaseOf: the framework class a class extends", () => {
  const file = fileOf(
    [
      'import { FileRedactor, Other as Alias } from "@agboss/core";',
      'import * as agboss from "@agboss/core/files";',
      'import { Foreign } from "foreign";',
      "export class A extends FileRedactor {}",
      "export class B extends Alias {}",
      "export class C extends agboss.Redactor {}",
      "export class D extends Foreign {}",
      "export class E implements FileRedactor {}",
      "export class F {}",
      "export class G implements Marker, Other extends FileRedactor {}",
      "export class H extends mixin(FileRedactor) {}",
      "export class I extends FileRedactor implements Marker {}",
    ].join("\n"),
  );
  it.each([
    ["A", "FileRedactor", "a named import"],
    ["B", "Other", "a renamed import: the name it is exported by"],
    ["C", "Redactor", "a namespace import's member"],
    ["I", "FileRedactor", "a class that extends and implements"],
  ])("%s extends %s: %s", (name, expected) => {
    expect(frameworkBaseOf(classOf(file, name))).toBe(expected);
  });
  it.each([
    ["D", "a class of another module"],
    ["E", "a class that only implements"],
    ["F", "a class with no heritage"],
    ["H", "a base made by a call"],
  ])("%s extends nothing of the framework: %s", (name) => {
    expect(frameworkBaseOf(classOf(file, name))).toBeUndefined();
  });
});

describe("frameworkCalleeName and frameworkImportOf: the helper a callee names, told by the import", () => {
  const file = fileOf(
    [
      'import { toolCall, evalCase as ec } from "@agboss/core/eval";',
      'import * as core from "@agboss/core";',
      'import { toolCall as fake } from "other";',
      'import defaultThing from "@agboss/core";',
      'import "@agboss/core";',
      "function local() {}",
      "toolCall(A);",
      "ec(A);",
      "core.sameDecision(A);",
      "fake(A);",
      "local(A);",
      "toolCall(A)(B);",
      "core.deep.sameDecision(A);",
      "other.sameDecision(A);",
      "toolCall;",
    ].join("\n"),
  );
  const calls = file.statements.filter(ts.isExpressionStatement).map((one) => one.expression);
  const nameAt = (index: number): string | undefined => {
    const expression = defined(calls[index]);
    return frameworkCalleeName(
      ts.isCallExpression(expression) ? expression.expression : expression,
    );
  };
  it.each([
    [0, "toolCall", "a named import"],
    [1, "evalCase", "a renamed import: the name it is exported by"],
    [2, "sameDecision", "a member of a namespace import"],
  ])("call %i is %s: %s", (index, expected) => {
    expect(nameAt(index)).toBe(expected);
  });
  it.each([
    [3, "a name of another module"],
    [4, "a function of the file"],
    [6, "a member of a member"],
    [7, "a member of a name that is no import"],
  ])("call %i is none: %s", (index) => {
    expect(nameAt(index)).toBeUndefined();
  });
  it("is none for a callee that is itself a call, the bare name read as a value is a name", () => {
    expect(frameworkCalleeName(defined(calls[5]))).toBeUndefined();
    expect(frameworkCalleeName(defined(calls[8]))).toBe("toolCall");
  });
  it("frameworkImportOf is the name a local identifier stands for, none for what is not imported from the framework", () => {
    expect(frameworkImportOf(file, "ec")).toBe("evalCase");
    expect(frameworkImportOf(file, "toolCall")).toBe("toolCall");
    expect(frameworkImportOf(file, "fake")).toBeUndefined();
    expect(frameworkImportOf(file, "core")).toBeUndefined();
    expect(frameworkImportOf(file, "defaultThing")).toBeUndefined();
    expect(frameworkImportOf(file, "local")).toBeUndefined();
  });
});

describe("componentsOf and frameworkDecoratorName", () => {
  const project = projectOf({
    "src/a.ts": [
      'import { Tool, Agent } from "@agboss/core";',
      'import "@agboss/core";',
      "@Tool({ name: 'a-tool' })",
      "@Agent({ name: 'a-agent' })",
      "export class Both {}",
      "export namespace Ns { @Tool({ name: 'n' }) export class Nested {} }",
      "@Tool",
      "export class Bare {}",
      "@Unknown()",
      "export class Odd {}",
      "export const value = 1;",
    ].join("\n"),
    "src/b.ts":
      'import { Judge } from "@agboss/core";\n@Judge({ name: "j" })\nexport default class {}\n',
    "src/c.ts": "export class Nothing {}\n",
  });
  const found = componentsOf(project);
  it("is one component for each framework decorator of a top-level class, by file, in the order written", () => {
    expect(found.map((one) => `${one.file} ${one.className} @${one.decorator}`)).toEqual([
      "src/a.ts Both @Tool",
      "src/a.ts Both @Agent",
      "src/a.ts Bare @Tool",
      "src/b.ts default @Judge",
    ]);
  });
  it("names the framework decorator of each, by the import", () => {
    const [tool, agent, bare] = found;
    expect(frameworkDecoratorName(defined(tool?.decoratorNode))).toBe("Tool");
    expect(frameworkDecoratorName(defined(agent?.decoratorNode))).toBe("Agent");
    expect(frameworkDecoratorName(defined(bare?.decoratorNode))).toBe("Tool");
  });
  it("is none for a decorator that is not the framework's", () => {
    const file = defined(project.sourceFile("src/a.ts"));
    const odd = defined(ts.getDecorators(classOf(file, "Odd"))?.[0]);
    expect(frameworkDecoratorName(odd)).toBeUndefined();
  });
});
