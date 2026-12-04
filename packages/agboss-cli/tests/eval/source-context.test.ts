import { describe, expect, it } from "vitest";
import { contextOf } from "../../src/eval/source-context.js";
import { sourceProject } from "./source-digest-project.js";

/**
 * The digest of a suite with its closure that an inline hook is digested with (#1467, decision 123): the boundary of a component
 * the gate's source digest has, and the same refusals as a component's digest — a name two classes share, and a closure that may
 * miss code, have no digest.
 */

const suite = (name: string, body = ""): string =>
  [
    'import { EvalSuite } from "@agboss/core/eval";',
    `@EvalSuite({ name: "${name}-eval-suite", cases: [] })`,
    `export class ${name} { ${body} }`,
    "",
  ].join("\n");

const named = (name: string): new () => unknown => ({ name }) as never;

const contextFor = (files: Record<string, string>) => {
  const project = sourceProject({
    "src/desk.application.ts": 'import "../eval-suites/a.eval-suite.js";\nexport {};\n',
    ...files,
  });
  return contextOf(project.root, project.applicationFile);
};

describe("suiteClosureOf", () => {
  it("is a digest of the suite class, which a change of its body moves", () => {
    const one = contextFor({ "eval-suites/a.eval-suite.ts": suite("A") });
    const two = contextFor({ "eval-suites/a.eval-suite.ts": suite("A", "x = 2;") });
    expect(one.suiteClosureOf(named("A"))).toMatch(/^[0-9a-f]{64}$/);
    expect(two.suiteClosureOf(named("A"))).not.toBe(one.suiteClosureOf(named("A")));
    expect(one.suiteClosureOf(named("Nobody"))).toBeUndefined();
  });

  it("is none for a class name two suites share", () => {
    const context = contextFor({
      "eval-suites/a.eval-suite.ts": suite("A"),
      "eval-suites/b.eval-suite.ts": suite("A", "x = 2;"),
      "src/desk.application.ts":
        'import "../eval-suites/a.eval-suite.js";\nimport "../eval-suites/b.eval-suite.js";\nexport {};\n',
    });
    expect(context.suiteClosureOf(named("A"))).toBeUndefined();
  });

  it("is none for a closure that may miss code", () => {
    const context = contextFor({
      "eval-suites/a.eval-suite.ts": suite("A", "x = import(String(Math.random()));"),
    });
    expect(context.suiteClosureOf(named("A"))).toBeUndefined();
  });

  it("does not hold the body of a component of the system under test", () => {
    const tool = (body: string) =>
      `import { Tool } from "@agboss/core";\n@Tool({ name: "t" })\nexport class T { run() { return ${body}; } }\n`;
    const use = suite("A", "tool = T;").replace(
      'import { EvalSuite } from "@agboss/core/eval";',
      'import { EvalSuite } from "@agboss/core/eval";\nimport { T } from "../src/t.tool.js";',
    );
    const one = contextFor({ "eval-suites/a.eval-suite.ts": use, "src/t.tool.ts": tool("1") });
    const two = contextFor({ "eval-suites/a.eval-suite.ts": use, "src/t.tool.ts": tool("2") });
    expect(two.suiteClosureOf(named("A"))).toBe(one.suiteClosureOf(named("A")));
  });
});

describe("withSuiteClosure", () => {
  it("where the context has a suite closure that is none, a hook is digested by default: no fallback to the component digest", async () => {
    const { withSuiteClosure } = await import("../../src/eval/suite-surfaces-cli.js");
    const fn = (): number => 1;
    const base = { sourceDigestOf: () => "component" };
    const none = withSuiteClosure({ ...base, suiteClosureOf: () => undefined }, named("A"));
    expect(none.functionDigest).toBeUndefined();
    const some = withSuiteClosure({ ...base, suiteClosureOf: () => "closure" }, named("A"));
    const other = withSuiteClosure({ ...base, suiteClosureOf: () => "other" }, named("A"));
    expect(some.functionDigest?.(fn)).not.toBe(other.functionDigest?.(fn));
    const plain = withSuiteClosure(base, named("A"));
    expect(plain.functionDigest).toBeDefined();
  });
});
