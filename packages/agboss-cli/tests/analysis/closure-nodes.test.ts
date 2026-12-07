import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  closureOfNodes,
  closureOfStatement,
  declarationNamed,
  normalizedClosureText,
} from "../../src/analysis/closure.js";
import { projectOf } from "./project.js";

/** #1467: the closure of nodes that are no top-level statement, and the opaque boundary (a component is a marker, never its body). */

const caseNode = (project: ReturnType<typeof projectOf>, file: string): ts.Node => {
  let found: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isObjectLiteralExpression(node) &&
      found === undefined &&
      node.getText().includes("name: 'a'")
    )
      found = node;
    ts.forEachChild(node, visit);
  };
  const source = project.sourceFile(file);
  if (source === undefined) throw new Error("no file");
  visit(source);
  if (found === undefined) throw new Error("no node");
  return found;
};

const files = {
  "suite.ts": [
    'import { ORDER } from "./data.js";',
    'import { Refunds } from "./agent.js";',
    'import { Stub } from "./stub.js";',
    "const unrelated = 1;",
    "globalThis.suiteLoaded = true;",
    "export const cases = [{ name: 'a', input: ORDER, agent: Refunds, stub: Stub }];",
  ].join("\n"),
  "data.ts": "export const ORDER = { order: 7 };\nexport const other = 2;",
  "agent.ts": [
    'import { Agent } from "@agboss/core";',
    'import { helper } from "./helper.js";',
    "@Agent({ name: 'refunds-agent' })",
    "export class Refunds { run() { return helper(); } }",
    "globalThis.sideEffectOfAgentFile = 1;",
  ].join("\n"),
  "helper.ts": "export const helper = () => 'v1';",
  "stub.ts": [
    'import { Injectable } from "@agboss/core";',
    "@Injectable()",
    "export class Stub { answer() { return 'v1'; } }",
  ].join("\n"),
};

const opaque = (project: ReturnType<typeof projectOf>) => (statement: ts.Statement) => {
  if (!ts.isClassDeclaration(statement)) return undefined;
  const text = statement.getFullText();
  return text.includes("@Agent(")
    ? `component:Agent:${statement.name?.text ?? "default"}`
    : undefined;
};

describe("closureOfNodes", () => {
  const project = projectOf(files);
  const node = caseNode(project, "suite.ts");

  it("follows what the nodes refer to, transitively, and brings the file's top-level code", () => {
    const closure = closureOfNodes(project, [node]);
    expect(closure.complete).toBe(true);
    const text = normalizedClosureText(closure);
    expect(text).toContain("order");
    // an agent is followed in full without a boundary: its body, its helper and its file's top-level code
    expect(text).toContain("'v1'".replace(/'/g, '"'));
    expect(text).toContain("sideEffectOfAgentFile");
    expect(closure.files).toEqual(["agent.ts", "data.ts", "helper.ts", "stub.ts", "suite.ts"]);
    expect(closure.opaque).toEqual([]);
    // the file's top-level code runs when it loads; a declaration nothing refers to does not
    expect(text).toContain("suiteLoaded");
    expect(text).not.toContain("unrelated");
  });

  it("a node that is not in the project is refused", () => {
    const other = ts.createSourceFile(
      "x.ts",
      "const a = { order: 1 };",
      ts.ScriptTarget.ES2022,
      true,
    );
    expect(() => closureOfNodes(project, [other.statements[0] as ts.Node])).toThrow(
      "closureOfNodes: the node is not in the project",
    );
  });

  it("with an opaque boundary a component is a marker: its body, its helper, its file are left out", () => {
    const closure = closureOfNodes(project, [node], { opaque: opaque(project) });
    const text = normalizedClosureText(closure);
    expect(closure.opaque).toEqual(["component:Agent:Refunds"]);
    expect(text).toContain("opaque component:Agent:Refunds");
    expect(text).not.toContain("sideEffectOfAgentFile");
    expect(closure.files).toEqual(["data.ts", "stub.ts", "suite.ts"]);
    // a stub and a plain constant are the suite's own: followed in full
    expect(text).toContain("answer");
    expect(text).toContain("ORDER");
  });

  it("a fix inside a component changes nothing of the text; a change of a stub does", () => {
    const base = normalizedClosureText(
      closureOfNodes(project, [node], { opaque: opaque(project) }),
    );
    const fixed = projectOf({
      ...files,
      "helper.ts": "export const helper = () => 'v2';",
      "agent.ts": files["agent.ts"].replace("helper()", "helper() + 1"),
    });
    expect(
      normalizedClosureText(
        closureOfNodes(fixed, [caseNode(fixed, "suite.ts")], { opaque: opaque(fixed) }),
      ),
    ).toBe(base);
    const stubbed = projectOf({ ...files, "stub.ts": files["stub.ts"].replace("v1", "v2") });
    expect(
      normalizedClosureText(
        closureOfNodes(stubbed, [caseNode(stubbed, "suite.ts")], { opaque: opaque(stubbed) }),
      ),
    ).not.toBe(base);
  });

  it("a helper in another file that is changed changes the text", () => {
    const changed = projectOf({ ...files, "data.ts": "export const ORDER = { order: 8 };" });
    expect(
      normalizedClosureText(closureOfNodes(changed, [caseNode(changed, "suite.ts")])),
    ).not.toBe(normalizedClosureText(closureOfNodes(project, [node])));
  });

  it("the root of closureOfStatement is never opaque, even for a component", () => {
    const statement = declarationNamed(project, "agent.ts", "Refunds");
    if (statement === undefined) throw new Error("no class");
    const closure = closureOfStatement(project, statement, { opaque: opaque(project) });
    expect(closure.root.name).toBe("Refunds");
    expect(closure.opaque).toEqual([]);
    expect(normalizedClosureText(closure)).toContain("helper");
  });
});
