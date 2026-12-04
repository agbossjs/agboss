import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sourceDigestOf, staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, link, rewrite, SUITE, sourceProject } from "./source-digest-project.js";

/**
 * #1467, ADR-0038, decision 117: the static source digest of cases, suites and judges. Nothing is loaded; the text and the data
 * files are read. What changes it: any token of the item's own code, of a helper in any file, of top-level code the item's files
 * run on load, of a stub, a prompt file, a fixtures file, a cassette. What does not: formatting, a fix inside a component of
 * `src/`, another case, a case added.
 */

const digestsOf = (files: Readonly<Record<string, string>> = {}) => {
  const project = sourceProject({ ...FILES, ...files });
  return {
    project,
    ...staticDigestsOf({ root: project.root, applicationFile: project.applicationFile }),
  };
};

const idOf = (suite = "desk-eval-suite") => ({
  policy: `suite-policy:${suite}`,
  one: `case:${suite}/refund-order-7`,
  two: `case:${suite}/refund-order-8`,
  judge: "judge:quality-judge",
});

/** What changed between two runs, by item. */
function movedBetween(
  before: ReturnType<typeof digestsOf>,
  after: ReturnType<typeof digestsOf>,
): string[] {
  return [...new Set([...before.items.keys(), ...after.items.keys()])]
    .filter((id) => before.items.get(id) !== after.items.get(id))
    .sort();
}

describe("what is digested", () => {
  const found = digestsOf();

  it("a policy per suite, a digest per written-out case, and a judge the suite names; no problem", () => {
    expect(found.problems).toEqual([]);
    expect([...found.items.keys()].sort()).toEqual(
      [idOf().policy, idOf().one, idOf().two, idOf().judge].sort(),
    );
    expect(new Set(found.items.values()).size).toBe(4);
    for (const digest of found.items.values()) expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(found.dynamicSuites.size).toBe(0);
  });

  it("is the same on a second run of the same files: nothing in it is a time, a path or an order", () => {
    const again = staticDigestsOf({
      root: found.project.root,
      applicationFile: found.project.applicationFile,
    });
    expect([...again.items]).toEqual([...found.items]);
  });
});

describe("what changes the digest of one item and no other", () => {
  const base = digestsOf();
  const edited = (path: string, from: string, to: string, text = FILES[path] ?? "") =>
    digestsOf({ [path]: text.replace(from, to) });

  it("a case's own value: that case alone", () => {
    const moved = edited("eval-suites/desk.eval-suite.ts", '"Refund 8"', '"Refund 80"');
    expect(movedBetween(base, moved)).toEqual([idOf().two]);
  });

  it("a threshold of the suite (runs): the policy alone, no case", () => {
    const moved = edited("eval-suites/desk.eval-suite.ts", "runs: 1", "runs: 3");
    expect(movedBetween(base, moved)).toEqual([idOf().policy]);
  });

  it("a judge's threshold and prompt text: the judge alone", () => {
    expect(movedBetween(base, edited("src/quality.judge.ts", "0.8", "0.5"))).toEqual([
      idOf().judge,
    ]);
    expect(movedBetween(base, edited("src/quality.prompt.md", "polite", "rude"))).toEqual([
      idOf().judge,
    ]);
  });

  it("a helper constant in another file a case reads: the cases that read it", () => {
    const moved = edited("eval-suites/data.ts", "Refund order 7", "Refund order 70");
    expect(movedBetween(base, moved)).toEqual([idOf().one]);
  });

  it("top-level code that runs when the suite's file loads: every item of the file", () => {
    const moved = edited(
      "eval-suites/desk.eval-suite.ts",
      "@EvalSuite({",
      "console.log('x');\n@EvalSuite({",
    );
    expect(movedBetween(base, moved)).toEqual([idOf().policy, idOf().one, idOf().two].sort());
  });

  it("an import of a file for its side effect (`import './evil.js'`) in the suite's file", () => {
    const moved = digestsOf({
      "eval-suites/desk.eval-suite.ts": `import "./evil.js";\n${SUITE}`,
      "eval-suites/evil.ts": "globalThis.evil = 1;\n",
    });
    expect(movedBetween(base, moved)).toEqual([idOf().policy, idOf().one, idOf().two].sort());
  });

  it("a case added or removed: no other item moves", () => {
    const more = SUITE.replace(
      "  ],\n})",
      '    { name: "refund-order-9", turns: [{ input: { text: "x" } }] },\n  ],\n})',
    );
    const moved = digestsOf({ "eval-suites/desk.eval-suite.ts": more });
    expect(movedBetween(base, moved)).toEqual(["case:desk-eval-suite/refund-order-9"]);
    expect(moved.items.get(idOf().one)).toBe(base.items.get(idOf().one));
  });

  it("formatting, comments and reordering of the properties of a case change nothing", () => {
    const pretty = SUITE.replace(
      '{ name: "refund-order-7", turns: [{ input: ORDER }], expected: { status: "finished" } }',
      '// the first\n{\n  name: "refund-order-7",\n  turns: [ { input: ORDER } ],\n  expected: { status: "finished" },\n}',
    );
    expect(movedBetween(base, digestsOf({ "eval-suites/desk.eval-suite.ts": pretty }))).toEqual([]);
  });
});

describe("the boundary of a component (rule 1): a fix in src/ re-signs no suite", () => {
  const base = digestsOf();

  it("the body and the helper of an @Agent a case names change no digest of a suite", () => {
    const fixed = digestsOf({
      "src/refunds.agent.ts": (FILES["src/refunds.agent.ts"] ?? "").replace(
        "helper()",
        "helper() + 1",
      ),
      "src/helper.ts": 'export const helper = () => "v2";\n',
    });
    expect(movedBetween(base, fixed)).toEqual([]);
  });

  it("the code of the workflow start the suite runs is no part of it either", () => {
    const decorated = (body: string) =>
      `import { WorkflowStart } from "@agboss/core";\n@WorkflowStart({})\nexport class DeskStart { run() { return ${body}; } }\n`;
    const before = digestsOf({ "src/desk.workflow.ts": decorated("1") });
    const fixed = digestsOf({
      "src/desk.workflow.ts": decorated("2"),
    });
    expect(movedBetween(before, fixed)).toEqual([]);
  });

  it("an @Injectable stub is the suite's own: its change moves the cases that name it", () => {
    const withStub = (answer: string) =>
      digestsOf({
        "eval-suites/desk.eval-suite.ts": SUITE.replace("agent: Refunds", "agent: Stub").replace(
          "import { ORDER }",
          'import { Stub } from "./stub.js";\nimport { ORDER }',
        ),
        "eval-suites/stub.ts": `import { Injectable } from "@agboss/core";\n@Injectable()\nexport class Stub { answer() { return "${answer}"; } }\n`,
      });
    expect(movedBetween(withStub("a"), withStub("b"))).toEqual([idOf().two]);
  });

  it("a judge is its own item: its code does not move the suite's digests, its prompt does not either", () => {
    const moved = digestsOf({
      "src/quality.judge.ts": (FILES["src/quality.judge.ts"] ?? "").replace("0.8", "0.1"),
    });
    expect(movedBetween(base, moved)).toEqual([idOf().judge]);
  });
});

describe("cases that are not written out (rule 2): the whole class, fail closed", () => {
  const dynamic = (builder: string) =>
    digestsOf({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        /cases: \[[\s\S]*?\n {2}\],/,
        "cases: buildCases(),",
      ).replace("import { ORDER }", 'import { buildCases } from "./build.js";\nimport { ORDER }'),
      "eval-suites/build.ts": builder,
    });

  it("every case of the suite shares one digest, by the suite's name; the policy is its own", () => {
    const found = dynamic("export const buildCases = () => [];\n");
    expect(found.problems).toEqual([]);
    expect([...found.dynamicSuites.keys()]).toEqual(["desk-eval-suite"]);
    expect([...found.items.keys()].sort()).toEqual([idOf().policy, idOf().judge].sort());
    expect(sourceDigestOf(found, "case:desk-eval-suite/anything")).toBe(
      found.dynamicSuites.get("desk-eval-suite"),
    );
    expect(sourceDigestOf(found, "case:other-eval-suite/anything")).toBeUndefined();
    expect(sourceDigestOf(found, idOf().policy)).toBe(found.items.get(idOf().policy));
  });

  it("a change of the function that builds them, in another file, moves it", () => {
    const one = dynamic("export const buildCases = () => [1];\n");
    const two = dynamic("export const buildCases = () => [2];\n");
    expect(one.dynamicSuites.get("desk-eval-suite")).not.toBe(
      two.dynamicSuites.get("desk-eval-suite"),
    );
  });

  it.each([
    ["a spread in the array", "cases: [...base, extra]"],
    ["a name that is not a literal", "cases: [{ name: `a${1}`, input: ORDER }]"],
    ["a computed name", 'cases: [{ ["name"]: "a", input: ORDER }]'],
    ["two cases of one name", 'cases: [{ name: "a", input: ORDER }, { name: "a", input: ORDER }]'],
    ["a call that is no evalCase", 'cases: [makeCase("a")]'],
    ["a spread in the suite's options", '...shared, cases: [{ name: "a", input: ORDER }]'],
  ])("%s is dynamic", (_what, cases) => {
    const found = digestsOf({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(/cases: \[[\s\S]*?\n {2}\],/, `${cases},`),
    });
    expect([...found.dynamicSuites.keys()]).toEqual(["desk-eval-suite"]);
    expect([...found.items.keys()].some((id) => id.startsWith("case:"))).toBe(false);
  });

  it('evalCase({ name: "…" }) from the framework is a written-out case', () => {
    const found = digestsOf({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        '{ name: "refund-order-8", turns: [{ input: { text: "Refund 8" } }], agent: Refunds }',
        'evalCase({ name: "refund-order-8", turns: [] })',
      ).replace("import { EvalSuite }", "import { EvalSuite, evalCase }"),
    });
    expect(found.items.has(idOf().two)).toBe(true);
    expect(found.dynamicSuites.size).toBe(0);
  });

  it("an evalCase that is another module's function is not the framework's: dynamic", () => {
    const found = digestsOf({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        '{ name: "refund-order-8", turns: [{ input: { text: "Refund 8" } }], agent: Refunds }',
        'evalCase({ name: "refund-order-8" })',
      ).replace("import { ORDER }", 'import { evalCase } from "./mine.js";\nimport { ORDER }'),
      "eval-suites/mine.ts": "export const evalCase = (x: unknown) => x;\n",
    });
    expect(found.dynamicSuites.has("desk-eval-suite")).toBe(true);
  });
});

describe("what the analyzer cannot vouch for is a problem, never a quiet digest", () => {
  const problems = (files: Readonly<Record<string, string>>) =>
    digestsOf(files).problems.map((one) => one.message);

  it("a suite whose name is not a literal, or whose options are not an object literal", () => {
    expect(
      problems({
        "eval-suites/desk.eval-suite.ts": SUITE.replace(
          'name: "desk-eval-suite"',
          "name: NAME",
        ).replace("@EvalSuite", "const NAME = 'x';\n@EvalSuite"),
      }),
    ).toEqual([expect.stringContaining("a literal name")]);
    expect(
      problems({
        "eval-suites/desk.eval-suite.ts": SUITE.replace(
          /@EvalSuite\(\{[\s\S]*?\}\)\n/,
          "@EvalSuite(OPTIONS)\n",
        ),
      }),
    ).toEqual([expect.stringContaining("a literal name")]);
  });

  it("two suites of one name", () => {
    expect(
      problems({ "eval-suites/again.eval-suite.ts": SUITE.replace("DeskSuite", "DeskSuiteTwo") }),
    ).toEqual(["two suites are named desk-eval-suite"]);
  });

  it("a dynamic import with a computed argument in the code behind a case", () => {
    const found = problems({
      "eval-suites/data.ts":
        'export const ORDER = { text: "x" };\nexport const later = (name: string) => import(name);\n',
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "input: ORDER }]",
        "input: ORDER, later }]",
      ).replace("import { ORDER }", "import { ORDER, later }"),
    });
    expect(found).toEqual([]);
    const deferred = digestsOf({
      "eval-suites/data.ts":
        'export const ORDER = { text: "x" };\nexport const later = (name: string) => import(name);\n',
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "input: ORDER }]",
        "input: ORDER, later }]",
      ).replace("import { ORDER }", "import { ORDER, later }"),
    }).deferred;
    expect([...deferred.values()].flat().join("\n")).toContain(
      "CallExpression at eval-suites/data.ts:",
    );
  });

  it("a syntax error in a file a digest reads", () => {
    const found = digestsOf({ "eval-suites/data.ts": "export const ORDER = {;\n" });
    expect(found.problems.map((one) => [one.file, one.message])).toEqual([
      ["eval-suites/data.ts", "the file has syntax errors"],
    ]);
  });

  it("a judge whose prompt is not written out, whose name is not a literal, two of one name", () => {
    expect(
      problems({
        "src/quality.judge.ts": (FILES["src/quality.judge.ts"] ?? "")
          .replace('"./quality.prompt.md"', "PROMPT")
          .replace("@Judge", "const PROMPT = './x.md';\n@Judge"),
      }),
    ).toEqual([expect.stringContaining("the prompt is not written out as paths and inline texts")]);
    expect(
      problems({
        "src/quality.judge.ts": (FILES["src/quality.judge.ts"] ?? "")
          .replace('"quality-judge"', "NAME")
          .replace("@Judge", "const NAME = 'x';\n@Judge"),
      }),
    ).toEqual([expect.stringContaining("the judge's name is not a string literal")]);
    expect(
      problems({
        "src/quality.judge.ts": (FILES["src/quality.judge.ts"] ?? "").replace(
          /@Judge\(\{[^)]*\}\)/,
          "@Judge(OPTIONS)",
        ),
      }),
    ).toEqual([expect.stringContaining("so its name is not known")]);
  });
});

describe("the files a digest reads are data, never followed out of the project", () => {
  it("a prompt that is a symbolic link is a problem, not a read", () => {
    const project = sourceProject({ ...FILES });
    rewrite(project.root, "outside.md", "secret");
    // replace the prompt by a link to a file in the project: still a link
    link(project.root, "src/linked.md", join(project.root, "outside.md"));
    rewrite(
      project.root,
      "src/quality.judge.ts",
      (FILES["src/quality.judge.ts"] ?? "").replace("./quality.prompt.md", "./linked.md"),
    );
    const found = staticDigestsOf({ root: project.root, applicationFile: project.applicationFile });
    expect(found.problems.map((one) => one.message)).toEqual([
      "prompt:./linked.md is a symbolic link: it is not read, so it cannot be digested",
    ]);
  });

  it("a prompt outside the project (a `..` path) is a problem", () => {
    const found = digestsOf({
      "src/quality.judge.ts": (FILES["src/quality.judge.ts"] ?? "").replace(
        "./quality.prompt.md",
        "../../outside.md",
      ),
    });
    expect(found.problems.map((one) => one.message)).toEqual([
      "prompt:../../outside.md is outside the project: it is not read, so it cannot be digested",
    ]);
  });

  it("a suite file that is a symbolic link is refused", () => {
    const project = sourceProject({
      ...FILES,
      "real/other.ts": SUITE.replace("desk-eval-suite", "other-eval-suite").replace(
        "DeskSuite",
        "Other",
      ),
    });
    link(project.root, "eval-suites/other.eval-suite.ts", join(project.root, "real", "other.ts"));
    const found = staticDigestsOf({ root: project.root, applicationFile: project.applicationFile });
    expect(found.problems.map((one) => [one.file, one.message])).toContainEqual([
      "eval-suites/other.eval-suite.ts",
      "the suite file is a symbolic link",
    ]);
  });

  it("the prompt file's content is in the judge's digest; a missing one is `absent`, and creating it moves the digest", () => {
    const missing = digestsOf({ "src/quality.prompt.md": "" });
    const none = sourceProject({ ...FILES });
    const base = staticDigestsOf({ root: none.root, applicationFile: none.applicationFile });
    expect(missing.items.get(idOf().judge)).not.toBe(base.items.get(idOf().judge));
    writeFileSync(join(none.root, "src", "quality.prompt.md"), "other text\n");
    expect(
      staticDigestsOf({ root: none.root, applicationFile: none.applicationFile }).items.get(
        idOf().judge,
      ),
    ).not.toBe(base.items.get(idOf().judge));
  });
});

describe("cassettes and fixtures", () => {
  const cassette = (name: string, files: Readonly<Record<string, string>> = {}) =>
    digestsOf({
      "eval-suites/desk.eval-suite.ts": `const PATH = "./x.json";\nconst MODEL = {};\n${SUITE.replace("  runs: 1,", `  runs: 1,\n  ${name},`)}`,
      ...files,
    });

  it("a tool cassette's content is in the policy and every case; its absence is a state of its own", () => {
    const absent = cassette('toolCassette: "./desk.tool-cassette.json"');
    const present = cassette('toolCassette: "./desk.tool-cassette.json"', {
      "eval-suites/desk.tool-cassette.json": "{}",
    });
    const changed = cassette('toolCassette: "./desk.tool-cassette.json"', {
      "eval-suites/desk.tool-cassette.json": '{"a":1}',
    });
    expect(movedBetween(absent, present)).toEqual([idOf().policy, idOf().one, idOf().two].sort());
    expect(movedBetween(present, changed)).toEqual([idOf().policy, idOf().one, idOf().two].sort());
  });

  it("a model cassette is found by the suite's name and `dir`, as the core finds it", () => {
    const absent = cassette('modelCassette: { dir: "./snap" }');
    const present = cassette('modelCassette: { dir: "./snap" }', {
      "eval-suites/snap/desk-eval-suite.cassette.json": "[]",
    });
    expect(movedBetween(absent, present)).toEqual([idOf().policy, idOf().one, idOf().two].sort());
    const named = cassette('modelCassette: { dir: "./snap", name: "mine" }', {
      "eval-suites/snap/mine.cassette.json": "[]",
    });
    expect(named.problems).toEqual([]);
  });

  it("a cassette that is not a literal is a problem", () => {
    expect(cassette("toolCassette: PATH").problems.map((one) => one.message)).toEqual([
      "toolCassette is not a string literal",
    ]);
    expect(cassette("modelCassette: MODEL").problems.map((one) => one.message)).toEqual([
      "modelCassette is not an object literal of literals",
    ]);
  });

  it("a judge's fixtures file is in its digest, absent or not; two suites with different ones are a conflict", () => {
    const none = digestsOf();
    const withFixtures = digestsOf({
      "eval-suites/judges/quality-judge.fixtures.jsonl": '{"id":"a"}\n',
    });
    expect(movedBetween(none, withFixtures)).toEqual([idOf().judge]);
    const broken = digestsOf({ "eval-suites/judges/quality-judge.fixtures.jsonl": "{not json\n" });
    expect(broken.problems.map((one) => one.message)).toEqual([
      "judges/quality-judge.fixtures.jsonl is not JSON lines",
    ]);
    const conflict = digestsOf({
      "eval-suites/judges/quality-judge.fixtures.jsonl": '{"id":"a"}\n',
      "src/eval-suites/other.eval-suite.ts": SUITE.replace("desk-eval-suite", "other-eval-suite")
        .replace("DeskSuite", "Other")
        .replace(/\.\.\/src\//g, "../")
        .replace('"./data.js"', '"../../eval-suites/data.js"'),
    });
    expect(conflict.problems.map((one) => one.message)).toEqual([
      expect.stringContaining("different fixtures files in different suites"),
    ]);
  });

  const withFileFrom = (text: string): string =>
    `const RECEIPT = "./receipt.png";\n${text.replace("{ EvalSuite }", "{ EvalSuite, fileFrom }")}`;

  it("a fileFrom path in a case is a file the case reads: its content is in the case's digest alone", () => {
    const withFile = (content: string) =>
      digestsOf({
        "eval-suites/desk.eval-suite.ts": withFileFrom(SUITE).replace(
          '{ text: "Refund 8" }',
          '{ text: "Refund 8", receipt: fileFrom("./receipt.png") }',
        ),
        "eval-suites/receipt.png": content,
      });
    expect(movedBetween(withFile("a"), withFile("b"))).toEqual([idOf().two]);
    const dynamicPath = digestsOf({
      "eval-suites/desk.eval-suite.ts": withFileFrom(SUITE).replace(
        '{ text: "Refund 8" }',
        '{ text: "Refund 8", receipt: fileFrom(RECEIPT) }',
      ),
    });
    expect(dynamicPath.problems.map((one) => one.message)).toEqual([
      "a case of desk-eval-suite names a fileFrom path that is not a string literal",
    ]);
  });
});

describe("where the suites are looked for", () => {
  it("none: no digests and no problem", () => {
    const project = sourceProject({});
    expect(
      staticDigestsOf({ root: project.root, applicationFile: project.applicationFile }),
    ).toEqual({
      items: new Map(),
      dynamicSuites: new Map(),
      deferred: new Map(),
      problems: [],
    });
  });

  it("an `eval-suites` folder under the application's folder, at any depth, is read as the loader reads it", () => {
    const found = digestsOf({
      "src/eval-suites/nested.eval-suite.ts": SUITE.replace("desk-eval-suite", "nested-eval-suite")
        .replace("DeskSuite", "Nested")
        .replace(/\.\.\/src\//g, "../")
        .replace('"./data.js"', '"../../eval-suites/data.js"'),
    });
    expect(found.items.has("suite-policy:nested-eval-suite")).toBe(true);
    expect(found.items.has("suite-policy:desk-eval-suite")).toBe(true);
  });
});
