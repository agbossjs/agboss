import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { LIMITS } from "../../src/eval/source-digest/types.js";
import { FILES, SUITE, TSCONFIG, sourceProject } from "./source-digest-project.js";

/**
 * The words of each refusal of the static source digest (#1467), exactly, and the bounds exactly: what the gate prints to a
 * person is not a hint the tests only look for in part.
 */

const analysed = (files: Readonly<Record<string, string>> = {}) => {
  const project = sourceProject({ ...FILES, ...files });
  return { project, ...staticDigestsOf(project) };
};

const problems = (files: Readonly<Record<string, string>>): [string, string][] =>
  analysed(files).problems.map((one) => [one.file, one.message]);

const JUDGE = FILES["src/quality.judge.ts"] ?? "";
const suiteWith = (change: (text: string) => string) => ({
  "eval-suites/desk.eval-suite.ts": change(SUITE),
});

describe("the judges", () => {
  it("a judge with no name is named as its class is, in kebab case", () => {
    const found = analysed({
      "src/quality.judge.ts": JUDGE.replace('name: "quality-judge", ', ""),
    });
    expect(found.problems).toEqual([]);
    expect(found.items.has("judge:quality-judge")).toBe(true);
  });

  it("a judge with no prompt has no prompt file", () => {
    const found = analysed({
      "src/quality.judge.ts": JUDGE.replace(', prompt: "./quality.prompt.md"', ""),
    });
    expect(found.problems).toEqual([]);
  });

  it("its words: options, a name, a prompt that is not written out", () => {
    expect(
      problems({ "src/quality.judge.ts": JUDGE.replace(/@Judge\(\{[^)]*\}\)/, "@Judge(OPTIONS)") }),
    ).toEqual([
      [
        "src/quality.judge.ts",
        "QualityJudge: @Judge is not called with an object literal, so its name is not known",
      ],
    ]);
    expect(
      problems({
        "src/quality.judge.ts": JUDGE.replace('"quality-judge"', "NAME").replace(
          "@Judge",
          "const NAME = 'x';\n@Judge",
        ),
      }),
    ).toEqual([["src/quality.judge.ts", "QualityJudge: the judge's name is not a string literal"]]);
    expect(
      problems({
        "src/quality.judge.ts": JUDGE.replace('"./quality.prompt.md"', "PROMPT").replace(
          "@Judge",
          "const PROMPT = './x.md';\n@Judge",
        ),
      }),
    ).toEqual([
      [
        "src/quality.judge.ts",
        "QualityJudge: the prompt is not written out as paths and inline texts, so its files cannot be told",
      ],
    ]);
  });

  it("its fixtures: a link, a text that is no JSON lines, two suites that differ", () => {
    const project = sourceProject({ ...FILES });
    mkdirSync(join(project.root, "eval-suites", "judges"), { recursive: true });
    writeFileSync(
      join(project.root, "eval-suites", "judges", "quality-judge.fixtures.jsonl"),
      "{not json\n",
    );
    const bad = staticDigestsOf(project);
    expect(bad.problems.map((one) => [one.file, one.message])).toEqual([
      ["src/quality.judge.ts", "judges/quality-judge.fixtures.jsonl is not JSON lines"],
    ]);
    const twin = analysed({
      "eval-suites/judges/quality-judge.fixtures.jsonl": '{"id":"a"}\n',
      "src/eval-suites/other.eval-suite.ts": SUITE.replace("desk-eval-suite", "other-eval-suite")
        .replace("DeskSuite", "Other")
        .replace(/\.\.\/src\//g, "../")
        .replace('"./data.js"', '"../../eval-suites/data.js"'),
    });
    expect(twin.problems.map((one) => [one.file, one.message])).toEqual([
      [
        "src/quality.judge.ts",
        "judge quality-judge has different fixtures files in different suites: a judge is one signed item with one set of fixtures",
      ],
    ]);
  });

  it("two judges of one name", () => {
    const found = analysed({
      "src/other.judge.ts": JUDGE.replace("QualityJudge", "OtherJudge"),
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "  judges: [QualityJudge],",
        "  judges: [QualityJudge, OtherJudge],",
      ).replace(
        "import { QualityJudge }",
        'import { OtherJudge } from "../src/other.judge.js";\nimport { QualityJudge }',
      ),
    });
    expect(found.problems.map((one) => one.message)).toContain(
      "two judges are named quality-judge",
    );
  });
});

describe("the suites", () => {
  it("its words: a suite whose options are no object, two of one name, a dataset, a cassette that is no literal, a fileFrom that is none", () => {
    expect(
      problems(
        suiteWith((text) => text.replace(/@EvalSuite\(\{[\s\S]*?\n\}\)/, "@EvalSuite(OPTIONS)")),
      ),
    ).toEqual([
      [
        "eval-suites/desk.eval-suite.ts",
        "DeskSuite: @EvalSuite is not called with an object literal that has a literal name, so its items are not known",
      ],
    ]);
    expect(
      problems({
        "eval-suites/second.eval-suite.ts": SUITE.replace("DeskSuite", "Second"),
      }),
    ).toEqual([["eval-suites/second.eval-suite.ts", "two suites are named desk-eval-suite"]]);
    expect(
      problems(
        suiteWith((text) =>
          text.replace("  cases: [", '  casesFrom: "./cases.jsonl",\n  cases: ['),
        ),
      ),
    ).toEqual([
      [
        "eval-suites/desk.eval-suite.ts",
        "the dataset ./cases.jsonl is not there: its records are not digested",
      ],
    ]);
    expect(
      problems(
        suiteWith(
          (text) =>
            `const P = "./x";\n${text.replace("  runs: 1,", "  runs: 1,\n  toolCassette: P,")}`,
        ),
      ),
    ).toEqual([["eval-suites/desk.eval-suite.ts", "toolCassette is not a string literal"]]);
    expect(
      problems(
        suiteWith(
          (text) =>
            `const M = {};\n${text.replace("  runs: 1,", "  runs: 1,\n  modelCassette: M,")}`,
        ),
      ),
    ).toEqual([
      ["eval-suites/desk.eval-suite.ts", "modelCassette is not an object literal of literals"],
    ]);
    expect(
      problems(
        suiteWith(
          (text) =>
            `const R = "x";\n${text.replace('{ text: "Refund 8" }', '{ text: "Refund 8", r: fileFrom(R) }').replace("{ EvalSuite }", "{ EvalSuite, fileFrom }")}`,
        ),
      ),
    ).toEqual([
      [
        "eval-suites/desk.eval-suite.ts",
        "a case of desk-eval-suite names a fileFrom path that is not a string literal",
      ],
    ]);
  });

  it("a model cassette has the default folder and the suite's name; a policy has the cassettes in it", () => {
    const base = analysed(
      suiteWith((text) => text.replace("  runs: 1,", "  runs: 1,\n  modelCassette: {},")),
    );
    const present = analysed({
      ...suiteWith((text) => text.replace("  runs: 1,", "  runs: 1,\n  modelCassette: {},")),
      "eval-suites/__cassettes__/desk-eval-suite.cassette.json": "[]",
    });
    expect(base.items.get("suite-policy:desk-eval-suite")).not.toBe(
      present.items.get("suite-policy:desk-eval-suite"),
    );
  });

  it("two classes of one component name that a case names are told", () => {
    const tool = (body: string) =>
      `import { Tool } from "@agboss/core";\n@Tool({ name: "t" })\nexport class RefundTool { run() { return ${body}; } }\n`;
    const found = analysed({
      "src/a/refund.tool.ts": tool("1"),
      "src/b/refund.tool.ts": tool("2"),
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "import { QualityJudge }",
        'import { RefundTool as A } from "../src/a/refund.tool.js";\nimport { RefundTool as B } from "../src/b/refund.tool.js";\nimport { QualityJudge }',
      ).replace('expected: { status: "finished" }', "tools: { forbidden: [A, B] }"),
    });
    expect(found.problems.map((one) => [one.file, one.message])).toContainEqual([
      "eval-suites/desk.eval-suite.ts",
      "component:Tool:RefundTool: two classes of this name are referenced",
    ]);
  });
});

describe("what the project is", () => {
  /** The problems for a project at a fresh root whose tsconfig.json is `text` (none: not written). */
  const problemsWith = (text: string | undefined): readonly { file: string; message: string }[] => {
    const outer = mkdtempSync(join(tmpdir(), "agboss-1467-msg-"));
    for (const [path, body] of Object.entries({
      ...FILES,
      "package.json": "{}",
      "src/desk.application.ts": "export {};\n",
      ...(text === undefined ? {} : { "tsconfig.json": text }),
    })) {
      mkdirSync(join(outer, path, ".."), { recursive: true });
      writeFileSync(join(outer, path), body);
    }
    return staticDigestsOf({
      root: outer,
      applicationFile: join(outer, "src", "desk.application.ts"),
    }).problems;
  };

  it.each([
    [
      "no tsconfig",
      undefined,
      "[source.tsconfig-missing] the project has no tsconfig.json at its root: add one, the options its code is read with are not known (tsconfig.json is not there)",
    ],
    [
      "a tsconfig that is no JSON",
      "{ nope",
      "[source.tsconfig-invalid] the project's tsconfig.json cannot be parsed: the options its code is read with are not known (",
    ],
    [
      "a tsconfig with an option that does not hold",
      '{ "compilerOptions": { "target": "ES9000" } }',
      "[source.tsconfig-invalid] the project's tsconfig.json cannot be parsed: the options its code is read with are not known (Argument for '--target' option must be",
    ],
    [
      "a tsconfig that extends one that is not there",
      '{ "extends": "./base.json" }',
      "[source.tsconfig-invalid] the project's tsconfig.json cannot be parsed: the options its code is read with are not known (Cannot read file '",
    ],
  ])("%s refuses every digest, with its own code and its words", (_name, text, message) => {
    const problems = problemsWith(text);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.file).toBe("tsconfig.json");
    expect(problems[0]?.message.startsWith(message)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)(
    "a tsconfig that cannot be read refuses every digest, as unreadable",
    () => {
      const outer = mkdtempSync(join(tmpdir(), "agboss-1467-msg-"));
      for (const [path, body] of Object.entries({
        ...FILES,
        "package.json": "{}",
        "src/desk.application.ts": "export {};\n",
        "tsconfig.json": "{}",
      })) {
        mkdirSync(join(outer, path, ".."), { recursive: true });
        writeFileSync(join(outer, path), body);
      }
      chmodSync(join(outer, "tsconfig.json"), 0o000);
      try {
        expect(
          staticDigestsOf({
            root: outer,
            applicationFile: join(outer, "src", "desk.application.ts"),
          }).problems,
        ).toEqual([
          {
            file: "tsconfig.json",
            message:
              "[source.tsconfig-unreadable] the project's tsconfig.json cannot be read: the options its code is read with are not known (tsconfig.json cannot be read)",
          },
        ]);
      } finally {
        chmodSync(join(outer, "tsconfig.json"), 0o644);
      }
    },
  );

  it("a suite file that is outside the root", () => {
    const outer = sourceProject({ ...FILES });
    const inner = join(outer.root, "inner");
    mkdirSync(inner);
    writeFileSync(join(inner, "tsconfig.json"), TSCONFIG);
    const found = staticDigestsOf({ root: inner, applicationFile: outer.applicationFile });
    expect(found.problems).toEqual([
      {
        file: "../eval-suites/desk.eval-suite.ts",
        message: "the suite file is outside the project",
      },
    ]);
  });

  it("a tree the analyzer cannot get through, with its words", () => {
    const deep = `${"(".repeat(20000)}1${")".repeat(20000)}`;
    const found = analysed(suiteWith((text) => text.replace('"Refund 8"', deep)));
    expect(found.problems).toEqual([
      {
        file: ".",
        message: "the analyzer failed (RangeError): the source of the suites cannot be digested",
      },
    ]);
    expect(found.items.size).toBe(0);
  });

  it("a syntax error", () => {
    expect(problems({ "eval-suites/data.ts": "export const ORDER = ;\n" })).toContainEqual([
      "eval-suites/data.ts",
      "the file has syntax errors",
    ]);
  });
});

describe("the bounds", () => {
  /** Runs `body` with a limit lowered to `value`, and puts it back. */
  const lowered = (name: keyof typeof LIMITS, value: number, body: () => void): void => {
    const original = LIMITS[name];
    LIMITS[name] = value;
    try {
      body();
    } finally {
      LIMITS[name] = original;
    }
  };

  it("the limits are what the record says", () => {
    expect(LIMITS).toEqual({ suiteFiles: 500, closureFiles: 3000, cases: 5000 });
  });

  it("as many suite files as the limit are read, one more is refused, with the words", () => {
    const many = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_one, index) => [
          `eval-suites/s${String(index)}.eval-suite.ts`,
          "export {};\n",
        ]),
      );
    const refused = (count: number) => problems(many(count)).filter(([file]) => file === ".");
    lowered("suiteFiles", 4, () => {
      // the project has its own suite file besides
      expect(refused(2)).toEqual([]);
      expect(refused(3)).toEqual([]);
      expect(refused(4)).toEqual([
        [".", "the project has 5 suite files, more than the 4 the gate reads"],
      ]);
    });
  });

  it("a suite of as many cases as the limit is read, one of one more is refused, with the words", () => {
    const suite = (count: number) =>
      suiteWith((text) =>
        text.replace(
          /cases: \[[\s\S]*?\n {2}\],/,
          `cases: [${Array.from({ length: count }, (_o, i) => `{ name: "c${String(i)}", turns: [] }`).join(",")}],`,
        ),
      );
    lowered("cases", 3, () => {
      expect(problems(suite(3))).toEqual([]);
      expect(problems(suite(4))).toEqual([
        [
          "eval-suites/desk.eval-suite.ts",
          "desk-eval-suite has 4 cases written out, more than the 3 the gate reads",
        ],
      ]);
    });
  });

  it("the closures may reach as many files as the limit says, and not one more", () => {
    const reach = (): string[] => analysed().problems.map((one) => one.message);
    lowered("closureFiles", 1, () => {
      const [message] = reach();
      expect(message).toMatch(/^the suites reach \d+ files, more than the 1 the gate reads$/);
      const count = Number(/reach (\d+) files/.exec(message ?? "")?.[1]);
      lowered("closureFiles", count, () => {
        expect(reach()).toEqual([]);
      });
      lowered("closureFiles", count - 1, () => {
        expect(reach()).toHaveLength(1);
      });
    });
  });
});
