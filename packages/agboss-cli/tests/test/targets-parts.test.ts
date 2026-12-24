/** #1625 AC1 / AC5 — the names a command takes (a name, a class name, a file), the tests a name resolves to and the report read from the runner. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openProjectSource } from "../../src/cli/project-source.js";
import type { CliError } from "../../src/cli/errors.js";
import {
  matchesOf,
  kebabOf,
  nameLiteralOf,
  singleTarget,
  targetsOf,
} from "../../src/targets/component-targets.js";
import { projectRootOf, resolveTargets } from "../../src/test/targets.js";
import { fixture as cliFixture } from "../cli/agboss.js";
import { reportOf } from "../../src/test/vitest-json.js";
import { freshRoot, removeRoots, STATIC_PROJECT, TSCONFIG, writeFiles } from "../day2-project.js";
import ts from "typescript";

const made: string[] = [];
afterAll(() => {
  removeRoots();
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const projectOf = (files: Record<string, string>) => {
  const root = freshRoot("targets");
  writeFiles(root, { "package.json": "{}", "tsconfig.json": TSCONFIG, ...files });
  return {
    root,
    project: openProjectSource({
      root,
      files: Object.keys(files).filter((file) => file.endsWith(".ts")),
    }),
  };
};

const thrown = (body: () => unknown): CliError => {
  try {
    body();
  } catch (error) {
    return error as CliError;
  }
  throw new Error("nothing was thrown");
};

describe("AC1: the names a component answers to", () => {
  it("AC1: a class name is kebab-case: words at a lower-to-upper edge, an acronym before a word, digits kept", () => {
    expect(kebabOf("BillingAgent")).toBe("billing-agent");
    expect(kebabOf("HTTPTool")).toBe("http-tool");
    expect(kebabOf("XMLHttpTool")).toBe("xml-http-tool");
    expect(kebabOf("V2Router")).toBe("v2-router");
    expect(kebabOf("a")).toBe("a");
  });

  const decorator = (text: string): ts.Decorator | undefined => {
    const source = ts.createSourceFile(
      "a.ts",
      `${text}\nclass A {}\n`,
      ts.ScriptTarget.Latest,
      true,
    );
    const declaration = source.statements.find(ts.isClassDeclaration);
    return declaration === undefined ? undefined : ts.getDecorators(declaration)?.[0];
  };

  it("AC1: the name is the string literal of the decorator's options and nothing else", () => {
    const text = (source: string): string | undefined => {
      const found = decorator(source);
      return found === undefined ? undefined : nameLiteralOf(found)?.text;
    };

    expect(text('@Agent({ name: "x-agent" })')).toBe("x-agent");
    expect(text('@Agent({ description: "d", name: `y` })')).toBe("y");
    expect(text("@Agent()")).toBeUndefined();
    expect(text('@Agent("x-agent")')).toBeUndefined();
    expect(text("@Agent({ name: other })")).toBeUndefined();
    expect(text('@Agent({ "name": "q" })')).toBeUndefined();
    expect(text('@Agent({ ["name"]: "q" })')).toBeUndefined();
    expect(text("@Agent({ name })")).toBeUndefined();
    expect(text('@Agent({ nam: "q" })')).toBeUndefined();
    expect(text("@Agent")).toBeUndefined();
  });

  it("AC1: every component with its name (the literal, else the class in kebab-case), decorator, class and file", () => {
    const { project } = projectOf(STATIC_PROJECT);

    expect(
      targetsOf(project).map((one) => [one.name, one.className, one.decorator, one.file]),
    ).toEqual(
      [
        ["billing-agent", "BillingAgent", "Agent", "src/billing.agent.ts"],
        ["refund-tool", "RefundTool", "Tool", "src/refund.tool.ts"],
        ["desk-application", "DeskApplication", "Application", "src/desk.application.ts"],
      ].sort((a, b) => String(a[3]).localeCompare(String(b[3]))),
    );
  });

  it("AC1: a name, a class name and a file (./ and backslashes read) select; a part of a name does not", () => {
    const { project } = projectOf(STATIC_PROJECT);
    const all = targetsOf(project);
    const names = (typed: string): string[] => matchesOf(all, typed).map((one) => one.name);

    expect(names("billing-agent")).toEqual(["billing-agent"]);
    expect(names("BillingAgent")).toEqual(["billing-agent"]);
    expect(names("src/billing.agent.ts")).toEqual(["billing-agent"]);
    expect(names("./src/billing.agent.ts")).toEqual(["billing-agent"]);
    expect(names("src\\refund.tool.ts")).toEqual(["refund-tool"]);
    expect(names("src/./billing.agent.ts")).toEqual([]);
    expect(names("billing")).toEqual([]);
    expect(names("agent")).toEqual([]);
    expect(names("")).toEqual([]);
  });

  it("AC1: one target; none is the code's usage error with the closest name; two is target.ambiguous listing the files, the file picks one", () => {
    const { project } = projectOf({
      ...STATIC_PROJECT,
      "src/other/billing.agent.ts":
        'import { Agent } from "@agboss/core";\n@Agent({ name: "billing-agent", description: "x" })\nexport class OtherBilling {}\n',
    });
    const all = targetsOf(project);

    expect(singleTarget(all, "refund-tool", "x.not-found").file).toBe("src/refund.tool.ts");
    const missing = thrown(() => singleTarget(all, "refund-tol", "x.not-found"));
    expect(missing).toMatchObject({
      kind: "usage",
      code: "x.not-found",
      message: "no component or workflow of the project is named refund-tol",
      advice: { hint: 'Did you mean "refund-tool"?', details: { closest: "refund-tool" } },
    });
    const far = thrown(() => singleTarget(all, "zzzzzzzzzzzzzz", "y.code"));
    expect(far).toMatchObject({ code: "y.code" });
    expect(far.advice).toEqual({});
    const two = thrown(() => singleTarget(all, "billing-agent", "x.not-found"));
    expect(two).toMatchObject({
      kind: "usage",
      code: "target.ambiguous",
      message: "billing-agent names 2 components",
      advice: {
        hint: "name the source file instead",
        details: { files: ["src/billing.agent.ts", "src/other/billing.agent.ts"] },
      },
    });
    expect(
      singleTarget(all, "billing-agent", "x.not-found", "src/other/billing.agent.ts").className,
    ).toBe("OtherBilling");
    expect(thrown(() => singleTarget(all, "billing-agent", "n.f", "src/refund.tool.ts")).code).toBe(
      "n.f",
    );
  });
});

describe("AC5: the tests a name resolves to", () => {
  const fixture = () => {
    const root = freshRoot("resolve");
    writeFiles(root, {
      ...STATIC_PROJECT,
      "tests/refund.tool.test.ts": "// todo\n",
      "sub/keep.txt": "",
    });
    return root;
  };

  it("AC5: the root is the nearest folder with a package.json, else the working directory", () => {
    const root = fixture();
    const bare = mkdtempSync(join(tmpdir(), "no-package-"));
    made.push(bare);
    mkdirSync(join(bare, "a/b"), { recursive: true });

    expect(projectRootOf(join(root, "sub"))).toBe(root);
    expect(projectRootOf(root)).toBe(root);
    expect(projectRootOf(join(bare, "a/b"))).toBe(join(bare, "a/b"));
  });

  it("AC5: of two components in one file, and one that the application does not reach, each has its own tests or none", () => {
    const root = freshRoot("resolve-pairs");
    writeFiles(root, {
      ...STATIC_PROJECT,
      "src/desk.application.ts": (STATIC_PROJECT["src/desk.application.ts"] ?? "")
        .replace(
          "import { RefundTool }",
          'import { PairA, PairB } from "./pair.js";\nimport { Twin } from "./twin-a.js";\nimport { Twin as OtherTwin } from "./twin-b.js";\nimport { RefundTool }',
        )
        .replace(
          "[BillingAgent, RefundTool]",
          "[BillingAgent, RefundTool, PairA, PairB, Twin, OtherTwin]",
        ),
      "src/twin-a.ts":
        'import { Tool } from "@agboss/core";\n@Tool({ name: "twin-a", description: "x" })\nexport class Twin {}\n',
      "src/twin-b.ts":
        'import { Tool } from "@agboss/core";\n@Tool({ name: "twin-b", description: "x" })\nexport class Twin {}\n',
      "tests/twin.test.ts":
        'import { Twin } from "../src/twin-a.js";\nimport { expect, it } from "vitest";\nit("t", () => {\n  expect(Twin).toBeDefined();\n});\n',
      "src/pair.ts":
        'import { Agent, Tool } from "@agboss/core";\n@Tool({ description: "x" })\nexport class PairA {}\n@Agent({ name: "pair-b", description: "x" })\nexport class PairB {}\n',
      "src/loose.tool.ts":
        'import { Tool } from "@agboss/core";\n@Tool({ description: "x" })\nexport class LooseTool {}\n',
      "tests/loose.test.ts":
        'import { LooseTool } from "../src/loose.tool.js";\nimport { expect, it } from "vitest";\nit("l", () => {\n  expect(LooseTool).toBeDefined();\n});\n',
      "tests/pair.test.ts":
        'import { PairA } from "../src/pair.js";\nimport { expect, it } from "vitest";\nit("a", () => {\n  expect(PairA).toBeDefined();\n});\n',
    });
    const app = (): string => join(root, "src/desk.application.ts");

    expect(resolveTargets(root, root, ["PairA"], app).filters).toEqual(["tests/pair.test.ts"]);
    expect(thrown(() => resolveTargets(root, root, ["PairB"], app))).toMatchObject({
      code: "test.missing",
      message: "PairB has no test that covers it",
    });
    expect(resolveTargets(root, root, ["twin-a"], app).filters).toEqual(["tests/twin.test.ts"]);
    expect(thrown(() => resolveTargets(root, root, ["twin-b"], app))).toMatchObject({
      code: "test.missing",
      message: "Twin has no test that covers it",
    });
    expect(thrown(() => resolveTargets(root, root, ["LooseTool"], app))).toMatchObject({
      code: "test.missing",
      message: "LooseTool has no test that covers it",
    });
  });

  it("AC5: files and globs go as they are, relative to the root, once each, and the application is not read for them", () => {
    const root = fixture();
    let read = 0;
    const app = (): string => {
      read += 1;
      return join(root, "src/desk.application.ts");
    };

    const got = resolveTargets(
      root,
      join(root, "sub"),
      [
        "../tests/billing.agent.test.ts",
        "tests/*.test.ts",
        "tests/a?.ts",
        "t{1,2}",
        "t[ab]",
        "../tests/billing.agent.test.ts",
      ],
      app,
    );

    expect(got.filters).toEqual([
      "tests/billing.agent.test.ts",
      "sub/tests/*.test.ts",
      "sub/tests/a?.ts",
      "sub/t{1,2}",
      "sub/t[ab]",
    ]);
    expect(read).toBe(0);
  });

  it("AC5: a name resolves to the tests that cover it, the application read once for several names", () => {
    const root = fixture();
    let read = 0;
    const app = (): string => {
      read += 1;
      return join(root, "src/desk.application.ts");
    };

    expect(resolveTargets(root, root, ["billing-agent", "BillingAgent"], app).filters).toEqual([
      "tests/billing.agent.test.ts",
    ]);
    expect(read).toBe(1);
  });

  it("AC5: a name that is nothing is exit 2 naming the closest, or nothing when none is close; a component with no test is exit 7 with the command that writes one", () => {
    const root = fixture();
    const app = (): string => join(root, "src/desk.application.ts");

    expect(thrown(() => resolveTargets(root, root, ["billing-agnt"], app))).toMatchObject({
      kind: "usage",
      code: "test.target-not-found",
      message: "billing-agnt is no file, glob, component or workflow of the application",
      advice: { hint: "did you mean billing-agent?", details: { closest: "billing-agent" } },
    });
    expect(thrown(() => resolveTargets(root, root, ["zzzzzzzzzzzzzzzz"], app)).advice).toEqual({});
    expect(thrown(() => resolveTargets(root, root, ["refund-tool"], app))).toMatchObject({
      kind: "gate",
      code: "test.missing",
      message: "RefundTool has no test that covers it",
      advice: { nextCommand: "agboss generate test src/refund.tool.ts" },
    });
  });
});

describe("AC5: the report of the runner", () => {
  const text = (files: unknown): string => JSON.stringify({ testResults: files });

  it.each(["null", "{}", '{"testResults":5}', '{"testResults":null}', "[]", "3"])(
    "AC5: %s is no report",
    (input) => {
      expect(reportOf(input, "/p")).toBeUndefined();
    },
  );

  it("AC5: a text that is no JSON is a typed gate error with its hint", () => {
    const error = thrown(() => reportOf("not json", "/p"));

    expect(error).toMatchObject({
      kind: "gate",
      code: "tests.failed",
      message: "the test runner's report is not JSON",
      advice: { hint: "its output is on stderr" },
    });
  });

  it("AC5: counts per file, a failure per failed test with the first part of its message, the code a cassette failure names and its diff lines", () => {
    const stale =
      "StaleCassetteError: vcr.stale-cassette: f.json: a changed\n  closest: #0\n\n  model: a -> b  \n    at x.ts:1";
    const missing = "TestFailure: test.cassette-missing: no recording\n    at y.ts:2";
    const report = reportOf(
      text([
        {
          name: "/p/a.test.ts",
          status: "passed",
          assertionResults: [
            { status: "passed", fullName: "a" },
            { status: "failed", fullName: "stale", failureMessages: [stale] },
            { status: "failed", title: "no-full", failureMessages: [missing, "second"] },
            { status: "failed", failureMessages: ["x"] },
            { status: "pending" },
          ],
        },
        {
          name: "/elsewhere/b.test.ts",
          status: "passed",
          assertionResults: [{ status: "passed" }],
        },
        { status: "passed" },
      ]),
      "/p",
    );

    expect(report?.files).toEqual([
      { file: "a.test.ts", passed: 1, failed: 3, skipped: 1 },
      { file: "/elsewhere/b.test.ts", passed: 1, failed: 0, skipped: 0 },
      { file: "?", passed: 0, failed: 0, skipped: 0 },
    ]);
    expect(report?.totals).toEqual({ passed: 2, failed: 3, skipped: 1 });
    expect(report?.failures[0]).toEqual({
      file: "a.test.ts",
      test: "stale",
      message:
        "StaleCassetteError: vcr.stale-cassette: f.json: a changed\n  closest: #0\n\n  model: a -> b  ",
      code: "vcr.stale-cassette",
      cassetteDiff: ["  closest: #0", "  model: a -> b"],
    });
    expect(report?.failures[1]).toEqual({
      file: "a.test.ts",
      test: "no-full",
      message: "TestFailure: test.cassette-missing: no recording",
      code: "test.cassette-missing",
    });
    expect(report?.failures[2]).toEqual({ file: "a.test.ts", test: "?", message: "x" });
  });

  it("AC5: a file that did not load is a failure of the file; its message, or a sentence, says why", () => {
    const report = reportOf(
      text([
        {
          name: "/p/c.test.ts",
          status: "failed",
          message: "Cannot find module",
          assertionResults: [],
        },
        { name: "/p/d.test.ts", status: "failed" },
        { name: "/p/e.test.ts", status: "passed" },
      ]),
      "/p",
    );

    expect(report?.failures).toEqual([
      { file: "c.test.ts", test: "(file)", message: "Cannot find module" },
      { file: "d.test.ts", test: "(file)", message: "the file failed to load" },
    ]);
    expect(report?.totals).toEqual({ passed: 0, failed: 2, skipped: 0 });
  });

  it("AC5: the messages of one failed test are joined by lines", () => {
    const text = JSON.stringify({
      testResults: [
        {
          name: "/p/a.test.ts",
          status: "failed",
          assertionResults: [
            { status: "failed", title: "t", failureMessages: ["first", "second"] },
          ],
        },
      ],
    });

    expect(reportOf(text, "/p")?.failures[0]?.message).toBe("first\nsecond");
  });

  it("AC5: a failed test with no name, no title and no messages is still a failure, with the same keys and no more", () => {
    const text = JSON.stringify({
      testResults: [
        { name: "/p/a.test.ts", status: "failed", assertionResults: [{ status: "failed" }] },
      ],
    });

    expect(reportOf(text, "/p")?.failures).toStrictEqual([
      { file: "a.test.ts", test: "?", message: "" },
    ]);
  });

  it("AC5: a failed test of a file that loaded does not add a file failure; a message without a cassette code has no diff", () => {
    const report = reportOf(
      text([
        {
          name: "/p/a.test.ts",
          status: "failed",
          assertionResults: [
            { status: "failed", fullName: "t", failureMessages: ["boom\nsecond line"] },
          ],
        },
      ]),
      "/p",
    );

    expect(report?.failures).toEqual([
      { file: "a.test.ts", test: "t", message: "boom\nsecond line" },
    ]);
    expect(report?.totals.failed).toBe(1);
    expect(writeFileSync).toBeDefined();
  });

  it("AC5: under --fuzz and --chaos a workflow with no test is a target itself; another component without one is still test.missing", () => {
    const root = cliFixture("cli/prove");
    const app = (): string => join(root, "pay.application.ts");
    const resolved = (isProving: boolean, ...names: string[]) =>
      resolveTargets(root, root, names, app, isProving);

    const got = resolved(true, "pay-workflow", "PayWorkflow", "look-workflow");

    expect(got.filters).toEqual([]);
    expect(got.untested.map(({ name, className, file }) => [name, className, file])).toEqual([
      ["pay-workflow", "PayWorkflow", "pay.application.ts"],
      ["look-workflow", "LookWorkflow", "pay.application.ts"],
    ]);
    expect(thrown(() => resolved(false, "pay-workflow"))).toMatchObject({
      code: "test.missing",
      message: "PayWorkflow has no test that covers it",
    });
    expect(thrown(() => resolved(true, "pay-workflow", "pay-order-action"))).toMatchObject({
      code: "test.missing",
      message: "PayOrderAction has no test that covers it",
    });
  });
});
