import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { CliError } from "../../src/cli/errors.js";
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

describe("suiteClosureOf, for what is not a suite and for suites that share a file", () => {
  const twoSuites = (second: string): string =>
    [
      'import { EvalSuite } from "@agboss/core/eval";',
      '@EvalSuite({ name: "a-eval-suite", cases: [] })',
      "export class A { x = 1; }",
      '@EvalSuite({ name: "b-eval-suite", cases: [] })',
      `export class B { ${second} }`,
      "",
    ].join("\n");

  it("is none for a component that is not a suite", () => {
    const tool = `import { Tool } from "@agboss/core";\n@Tool({ name: "t" })\nexport class T { run() { return 1; } }\n`;
    const context = contextFor({
      "eval-suites/a.eval-suite.ts": suite("A"),
      "src/t.tool.ts": tool,
      "src/desk.application.ts":
        'import "../eval-suites/a.eval-suite.js";\nimport "./t.tool.js";\nexport {};\n',
    });

    expect(context.suiteClosureOf(named("A"))).toMatch(/^[0-9a-f]{64}$/u);
    expect(context.suiteClosureOf(named("T"))).toBeUndefined();
  });

  it("is none for a stub (an @Injectable) as for any component that is not a suite", () => {
    const stub = `import { Injectable } from "@agboss/core";\n@Injectable()\nexport class Stub { run() { return 1; } }\n`;
    const context = contextFor({
      "eval-suites/a.eval-suite.ts": suite("A"),
      "src/stub.ts": stub,
      "src/desk.application.ts":
        'import "../eval-suites/a.eval-suite.js";\nimport "./stub.js";\nexport {};\n',
    });

    expect(context.suiteClosureOf(named("A"))).toMatch(/^[0-9a-f]{64}$/u);
    expect(context.suiteClosureOf(named("Stub"))).toBeUndefined();
  });

  it("does not hold a neighbour suite of its file: that one's own digest covers it", () => {
    const one = contextFor({ "eval-suites/a.eval-suite.ts": twoSuites("y = 1;") });
    const two = contextFor({ "eval-suites/a.eval-suite.ts": twoSuites("y = 2;") });

    expect(two.suiteClosureOf(named("B"))).not.toBe(one.suiteClosureOf(named("B")));
    expect(two.suiteClosureOf(named("A"))).toBe(one.suiteClosureOf(named("A")));
  });

  it("is none for a name that an incomplete suite and a complete one share, whichever the analyzer meets first", () => {
    const incomplete = suite("A", "x = import(String(Math.random()));");
    const both = (first: string, second: string) =>
      contextFor({
        "eval-suites/a.eval-suite.ts": first,
        "eval-suites/b.eval-suite.ts": second,
        "src/desk.application.ts":
          'import "../eval-suites/a.eval-suite.js";\nimport "../eval-suites/b.eval-suite.js";\nexport {};\n',
      });

    expect(both(incomplete, suite("A")).suiteClosureOf(named("A"))).toBeUndefined();
    expect(both(suite("A"), incomplete).suiteClosureOf(named("A"))).toBeUndefined();
  });

  it("is none for a suite whose closure may miss code, and does not hold another by that name", () => {
    const context = contextFor({
      "eval-suites/a.eval-suite.ts": suite("A", "x = import(String(Math.random()));"),
      "eval-suites/b.eval-suite.ts": suite("B"),
      "src/desk.application.ts":
        'import "../eval-suites/a.eval-suite.js";\nimport "../eval-suites/b.eval-suite.js";\nexport {};\n',
    });

    expect(context.suiteClosureOf(named("A"))).toBeUndefined();
    expect(context.suiteClosureOf(named("B"))).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("closureOf", () => {
  const tool = (body: string) =>
    `import { Tool } from "@agboss/core";\n@Tool({ name: "t" })\nexport class T { run() { return ${body}; } }\n`;
  const contextOfTool = (body: string) => {
    const project = sourceProject({
      "src/desk.application.ts": 'import "./t.tool.js";\nexport {};\n',
      "src/t.tool.ts": tool(body),
    });
    return contextOf(project.root, project.applicationFile);
  };

  it("says complete for a component whose closure misses nothing, incomplete where it may, unknown for a class that is none", () => {
    expect(contextOfTool("1").closureOf(named("T"))).toBe("complete");
    expect(contextOfTool("import(String(Math.random()))").closureOf(named("T"))).toBe("incomplete");
    expect(contextOfTool("1").closureOf(named("Nobody"))).toBe("unknown");
  });

  it("digests @Judge classes reachable only from eval-suites/ without importing them from the application, and leaves non-judges out", () => {
    const project = sourceProject({
      "src/desk.application.ts": "export const app = 1;\n",
      "eval-suites/suite-only.judge.ts": [
        'import { Judge } from "@agboss/core";',
        '@Judge({ name: "suite-only-judge" })',
        "export class SuiteOnlyJudge { judge() { return { passed: true }; } }",
        "",
      ].join("\n"),
      "eval-suites/a.eval-suite.ts": [
        'import { EvalSuite } from "@agboss/core/eval";',
        'import { SuiteOnlyJudge } from "./suite-only.judge.js";',
        '@EvalSuite({ name: "a-eval-suite", judges: [SuiteOnlyJudge], cases: [] })',
        "export class SuiteOnlyEvalSuite {}",
        "",
      ].join("\n"),
    });
    const context = contextOf(project.root, project.applicationFile);

    expect(context.sourceDigestOf?.(named("SuiteOnlyJudge"))).toMatch(/^[0-9a-f]{64}$/u);
    expect(context.closureOf(named("SuiteOnlyJudge"))).toBe("complete");
    // non-judge classes in eval-suites/ are not pulled in through the judge fallback
    expect(context.sourceDigestOf?.(named("SuiteOnlyEvalSuite"))).toBeUndefined();
    expect(context.suiteClosureOf(named("SuiteOnlyEvalSuite"))).toBeUndefined();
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

describe("a project whose tsconfig cannot be taken has no digest, with a code of its own (#1467)", () => {
  const failureOf = (text: string | undefined): CliError => {
    const project = sourceProject({
      "src/desk.application.ts": 'import "../eval-suites/a.eval-suite.js";\nexport {};\n',
      "eval-suites/a.eval-suite.ts": suite("A"),
    });
    if (text === undefined) rmSync(join(project.root, "tsconfig.json"));
    else writeFileSync(join(project.root, "tsconfig.json"), text);
    const context = contextOf(project.root, project.applicationFile);
    for (const ask of [
      () => context.sourceDigestOf?.(named("A")),
      () => context.closureOf(named("A")),
      () => context.suiteClosureOf(named("A")),
    ]) {
      try {
        ask();
      } catch (error) {
        if (error instanceof CliError) return error;
        throw error;
      }
      throw new Error("a digest was given");
    }
    throw new Error("unreachable");
  };

  it.each([
    ["is missing", undefined, "source.tsconfig-missing", "add a tsconfig.json"],
    ["is no JSON", "{ nope", "source.tsconfig-invalid", "fix the project's tsconfig.json"],
  ])("a tsconfig that %s: language error %s", (_name, text, code, hint) => {
    const error = failureOf(text);
    expect(error.kind).toBe("language");
    expect(error.code).toBe(code);
    expect(error.message.startsWith("tsconfig.json: ")).toBe(true);
    expect(error.advice.hint).toContain(hint);
  });

  it("what is no failure of the tsconfig is not turned into one: it passes through as it is", () => {
    const project = sourceProject({
      "src/desk.application.ts": 'import "../eval-suites/a.eval-suite.js";\nexport {};\n',
      "eval-suites/a.eval-suite.ts": suite("A"),
    });
    const read = vi.spyOn(ts.sys, "readFile").mockImplementation(() => {
      throw new RangeError("the disk went away");
    });
    try {
      const context = contextOf(project.root, project.applicationFile);
      expect(() => context.sourceDigestOf?.(named("A"))).toThrow(RangeError);
    } finally {
      read.mockRestore();
    }
  });
});
