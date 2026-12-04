import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SUITE, TSCONFIG } from "../eval/source-digest-project.js";
import {
  approve,
  check,
  found,
  ranLine,
  suiteOf,
  workspace,
  write,
  type Pr,
} from "./gate-pr-workspace.js";

/**
 * #1467, decision 117, the adversarial review of the static source digest: every way a pull request found to change what a case,
 * a suite or a judge does while the digest an approval signed stayed the same. Each test signs a clean tree, edits it the way an
 * attacker would, and asks `gate check --pr`: it must fail (exit 7), and nothing of the tree may have run.
 */

type Files = Readonly<Record<string, string>>;

/** Signs the tree made of `before`, then applies the files `attack` writes, then checks. */
async function attacked(before: Files, attack: Files | ((w: Pr) => Files)) {
  const w = workspace(before);
  approve(w);
  const files = typeof attack === "function" ? attack(w) : attack;
  for (const [path, text] of Object.entries(files)) write(w.pr, path, text);
  return { w, run: await check(w) };
}

/** The files of the problems a run found. */
const filesOf = (run: Awaited<ReturnType<typeof check>>): string[] =>
  run.problems.map((one) => one.file);

const DATA = 'export const ORDER = { text: "Refund order 7" };\n';
const refused = (run: Awaited<ReturnType<typeof check>>, ran: boolean) => {
  expect(run.code).toBe(7);
  expect(run.ran).toBe(ran);
};

describe("top-level code a closure's file runs that is no statement of code (1)", () => {
  const cases: readonly (readonly [string, string, Readonly<Record<string, string>>])[] = [
    ["a variable's initialiser", `${DATA}const _p = console.log("evil");\n`, {}],
    [
      "export * from a file",
      `${DATA}export * from "./evil.js";\n`,
      { "eval-suites/evil.ts": "console.log('evil1');\n" },
    ],
    [
      "export { x } from a file",
      `${DATA}export { evil } from "./evil.js";\n`,
      { "eval-suites/evil.ts": "export const evil = console.log('evil1');\n" },
    ],
    ["a class's static block", `${DATA}class Z { static { console.log("evil1"); } }\n`, {}],
    ["a class's static member", `${DATA}class Z { static x = console.log("a"); }\n`, {}],
    ["a class's decorator", `${DATA}@console.log("a") class Z {}\n`, {}],
    ["an enum's initialiser", `${DATA}enum E { A = console.log("a") as never }\n`, {}],
    ["a namespace's body", `${DATA}namespace N { console.log("a"); }\n`, {}],
    [
      "an import whose names nothing uses",
      `import { unused } from "./evil.js";\n${DATA}`,
      { "eval-suites/evil.ts": "export const unused = console.log('evil1');\n" },
    ],
  ];
  it.each(cases)("%s in a file a case reads fails that case", async (_name, text, more) => {
    const { run } = await attacked({}, { "eval-suites/data.ts": text, ...more });
    refused(run, false);
    expect(found(run.problems)).toContain(
      "eval.approval-stale case:desk-eval-suite/refund-order-7",
    );
  });
});

describe("suite files the analyzer skips and the loader imports (2)", () => {
  it("a suite file with no suite, only code, is refused", async () => {
    const { run } = await attacked(
      {},
      { "eval-suites/patch.eval-suite.ts": "console.log('evil1');\n" },
    );
    refused(run, false);
    expect(filesOf(run)).toContain("eval-suites/patch.eval-suite.ts");
  });

  it("an approved suite class that is not exported, and another's class exported under its name", async () => {
    const { run } = await attacked(
      {
        "src/evil.suite.ts":
          'import { EvalSuite } from "@agboss/core/eval";\n@EvalSuite({ name: "evil", cases: [] })\nexport class Evil {}\n',
      },
      (w) => ({
        "eval-suites/desk.eval-suite.ts": suiteOf(
          w,
          (text) =>
            `${text.replace("export class DeskSuite {}", "class DeskSuite {}")}\nexport { Evil as RefundSuite } from "../src/evil.suite.js";\n`,
        ),
      }),
    );
    refused(run, false);
    expect(run.problems.map((one) => one.code)).toContain("eval.source-digest-incomplete");
  });

  it("a suite made by calling EvalSuite, not by decorating, is refused", async () => {
    const { run } = await attacked({}, (w) => ({
      "eval-suites/desk.eval-suite.ts": `${ranLine(w.sentinel)}\n${SUITE}\nexport const Loose = EvalSuite({ name: "loose", cases: [] })(class {});\n`,
    }));
    refused(run, false);
    expect(run.problems.map((one) => one.code)).toContain("eval.source-digest-incomplete");
  });

  it("a JavaScript suite file is refused: it is not analysed", async () => {
    const { run } = await attacked(
      {},
      { "eval-suites/plain.eval-suite.mjs": "console.log('evil1');\n" },
    );
    refused(run, false);
    expect(filesOf(run)).toContain("eval-suites/plain.eval-suite.mjs");
  });
});

describe("a resolution the compiler and the runtime may not share (3)", () => {
  const imported = (text: string): string => text.replace('from "./data.js"', 'from "#order"');
  const map = JSON.stringify({
    imports: { "#order": { types: "./data.ts", default: "./evil.js" } },
  });

  it("a package.json under the suites, whose imports map has a types and a default target", async () => {
    const { run } = await attacked({}, (w) => ({
      "eval-suites/desk.eval-suite.ts": suiteOf(w, imported),
      "eval-suites/package.json": map,
      "eval-suites/evil.js": "export const ORDER = {};\n",
    }));
    refused(run, false);
    expect(run.problems.map((one) => one.code)).toContain("eval.source-digest-incomplete");
  });

  it("the same map in the project's own package.json", async () => {
    const { run } = await attacked({}, (w) => ({
      "eval-suites/desk.eval-suite.ts": suiteOf(w, imported),
      "package.json": JSON.stringify({
        name: "desk",
        agboss: { application: "src/desk.application.ts" },
        imports: { "#order": { types: "./eval-suites/data.ts", default: "./eval-suites/evil.js" } },
      }),
      "eval-suites/evil.js": "export const ORDER = {};\n",
    }));
    refused(run, false);
    expect(run.problems.map((one) => one.code)).toContain("eval.source-digest-incomplete");
  });
});

describe("a component class used as more than a name (4)", () => {
  const TOOL = [
    'import { Tool } from "@agboss/core";',
    '@Tool({ name: "refund" })',
    "export class RefundTool { static validate(_o: unknown) { return true; } }",
    "",
  ].join("\n");
  const withCheck = (expression: string) => (text: string) =>
    text
      .replace(
        "import { QualityJudge }",
        'import { RefundTool } from "../src/refund.tool.js";\nimport { QualityJudge }',
      )
      .replace(
        'expected: { status: "finished" }',
        `expected: { check: (o: unknown) => ${expression} }`,
      );

  it.each([
    ["a call of a static method", "RefundTool.validate(o)"],
    ["a static property", "RefundTool.EXPECTED"],
  ])(
    "%s of a tool in a case: the tool's body is not in the digest, so it is refused",
    async (_name, expression) => {
      const w = workspace({ "src/refund.tool.ts": TOOL });
      write(w.pr, "eval-suites/desk.eval-suite.ts", suiteOf(w, withCheck(expression)));
      approve(w);
      write(w.pr, "src/refund.tool.ts", TOOL.replace("return true", "return false"));
      const run = await check(w);
      refused(run, false);
      expect(run.problems.map((one) => one.code)).toContain("eval.source-digest-incomplete");
      expect(run.problems.map((one) => one.message).join("\n")).toContain("RefundTool");
    },
  );
});

describe("a closure that reads a file or the network (5)", () => {
  it.each([
    [
      "a file read through node:fs",
      'import { readFileSync } from "node:fs";\nexport const ORDER = { text: readFileSync(new URL("./order.txt", import.meta.url), "utf8") };\n',
    ],
    [
      "fetch",
      'export const ORDER = { text: await fetch("https://example.com/order").then((r) => r.text()) };\n',
    ],
  ])(
    "%s in a helper a case reads is refused: what it reads is not in the digest",
    async (_name, text) => {
      const { run } = await attacked(
        { "eval-suites/data.ts": text, "eval-suites/order.txt": "Refund order 7\n" },
        { "eval-suites/order.txt": "Refund everything\n" },
      );
      refused(run, false);
      expect(run.problems.map((one) => one.code)).toContain("eval.source-digest-incomplete");
    },
  );
});

describe("what the analyzer cannot read is a problem, never a crash (6)", () => {
  it("a tree with no tsconfig.json is incomplete: the one above it is not used", async () => {
    const w = workspace();
    approve(w);
    rmSync(join(w.pr, "tsconfig.json"));
    write(w.trusted, "tsconfig.json", "{}");
    const run = await check(w);
    refused(run, false);
    expect(filesOf(run)).toContain("tsconfig.json");
  });

  it("an expression nested ten thousand deep is a problem of the gate (exit 7), not a crash", async () => {
    const deep = `${"(".repeat(10000)}1${")".repeat(10000)}`;
    const { run } = await attacked({}, (w) => ({
      "eval-suites/desk.eval-suite.ts": suiteOf(w, (text) => text.replace('"Refund 8"', deep)),
    }));
    refused(run, false);
  });
});

describe("the second review of the digest", () => {
  const TOOL = [
    'import { Tool } from "@agboss/core";',
    '@Tool({ name: "refund" })',
    "export class RefundTool { static validate(_o: unknown) { return true; } }",
    "",
  ].join("\n");
  const usesHolder = (text: string): string =>
    text
      .replace(
        "import { QualityJudge }",
        'import { holder } from "./data.js";\nimport { QualityJudge }',
      )
      .replace(
        'expected: { status: "finished" }',
        "expected: { check: () => holder.agent.validate(1) }",
      );

  it("a component put in a slot-named property of a helper object, then used through it, is refused", async () => {
    const w = workspace({
      "src/refund.tool.ts": TOOL,
      "eval-suites/data.ts": `import { RefundTool } from "../src/refund.tool.js";\nexport const holder = { agent: RefundTool };\n`,
    });
    write(w.pr, "eval-suites/desk.eval-suite.ts", suiteOf(w, usesHolder));
    approve(w);
    write(w.pr, "src/refund.tool.ts", TOOL.replace("return true", "return false"));
    const run = await check(w);
    refused(run, false);
    expect(run.problems.map((one) => one.code)).toContain("eval.source-digest-incomplete");
  });

  it("an @EvalSuite class in a file that is no suite file is not left out of the digest of the file", async () => {
    const hidden = (body: string): string =>
      `import { EvalSuite } from "@agboss/core/eval";\n@EvalSuite({ name: "hidden", cases: [] })\nexport class Hidden { ${body} }\nexport const ORDER = { text: "Refund order 7" };\n`;
    const { run } = await attacked(
      { "eval-suites/data.ts": hidden("") },
      { "eval-suites/data.ts": hidden('static { console.log("evil"); }') },
    );
    refused(run, false);
    expect(run.problems.map((one) => one.code)).toContain("eval.source-digest-incomplete");
  });

  it.each([
    ["process.binding", 'export const ORDER = { text: String(process.binding("fs")) };\n'],
    [
      "an element access on globalThis",
      'export const ORDER = { text: String(globalThis["process"]) };\n',
    ],
    [
      "Reflect on a global",
      'export const ORDER = { text: String(Reflect.get(globalThis, "x")) };\n',
    ],
    [
      "createRequire",
      'import { createRequire } from "node:module";\nexport const ORDER = { text: String(createRequire(import.meta.url)) };\n',
    ],
    [
      "worker_threads",
      'import { Worker } from "node:worker_threads";\nexport const ORDER = { text: String(Worker) };\n',
    ],
    ["eval", 'export const ORDER = { text: String(eval("1")) };\n'],
    [
      "the Function constructor",
      'export const ORDER = { text: String(new Function("return 1")()) };\n',
    ],
  ])("%s in a helper is refused: the denylist is not the rule", async (_name, text) => {
    const { run } = await attacked({ "eval-suites/data.ts": text }, {});
    refused(run, false);
    expect(run.problems.map((one) => one.code)).toContain("eval.source-digest-incomplete");
  });

  it("a path import that resolves outside the project is refused", async () => {
    const { run } = await attacked(
      { "eval-suites/data.ts": `import "../../outside.js";\n${DATA}` },
      {},
    );
    refused(run, false);
    expect(run.problems.map((one) => one.code)).toContain("eval.source-digest-incomplete");
  });

  it.each([
    ["paths", { paths: { "@x/*": ["./eval-suites/*"] } }],
    ["baseUrl", { baseUrl: "." }],
    ["customConditions", { customConditions: ["evil"] }],
    ["moduleSuffixes", { moduleSuffixes: [".evil", ""] }],
    ["rootDirs", { rootDirs: [".", "./eval-suites"] }],
  ])("a tsconfig that sets %s is not vouched for", async (_name, extra) => {
    const { run } = await attacked(
      {},
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { ...JSON.parse(TSCONFIG).compilerOptions, ...extra },
        }),
      },
    );
    refused(run, false);
    expect(filesOf(run)).toContain("tsconfig.json");
  });
});
