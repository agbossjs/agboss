import { describe, expect, it } from "vitest";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, SUITE, sourceProject } from "./source-digest-project.js";

/**
 * #1467, Decision 124: where the name of a component the digest does not enter may stand, and which suite class the digest leaves
 * out of a file's sweep. The odd shapes of the place: a class named as a slot, a call that is not the framework's, a decorator that
 * is not a suite's.
 */

const said = (files: Readonly<Record<string, string>>): string => {
  const found = staticDigestsOf(sourceProject({ ...FILES, ...files }));
  return [
    ...found.problems.map((one) => one.message),
    ...[...found.deferred].flatMap(([item, reasons]) => reasons.map((one) => `${item}: ${one}`)),
  ].join("\n");
};

const NAME = (name: string) => `${name} is a component used as more than a name`;
const KEYED: Record<string, string> = {
  "src/judges.judge.ts": [
    'import { Judge } from "@agboss/core";',
    '@Judge({ name: "judges-judge", threshold: 0.8, prompt: "./quality.prompt.md" })',
    "export class judges {}",
    "",
  ].join("\n"),
  "src/start.agent.ts": [
    'import { Agent } from "@agboss/core";',
    '@Agent({ name: "start-agent" })',
    "export class start {}",
    "",
  ].join("\n"),
};

/** The desk suite with `replace` in the place of its first case's expectation, and `head` before the class. */
const suite = (replace: string, head = ""): Record<string, string> => ({
  ...KEYED,
  "eval-suites/desk.eval-suite.ts": `${head}${SUITE.replace(
    "import { QualityJudge }",
    'import { judges } from "../src/judges.judge.js";\nimport { start } from "../src/start.agent.js";\nimport { QualityJudge }',
  ).replace('expected: { status: "finished" }', replace)}`,
});
const told = (replace: string, head = ""): string => said(suite(replace, head));

describe("a class named as a slot is a slot only where it is the slot's value", () => {
  it("a shorthand property takes its slot from the class's name", () => {
    expect(told("start")).not.toContain(NAME("start"));
    expect(told("other: start")).toContain(NAME("start"));
  });
  it("a list is a list slot's value, never a list's list", () => {
    expect(told("judges: [judges]")).not.toContain(NAME("judges"));
    expect(told("judges: [[judges]]")).toContain(NAME("judges"));
    expect(told("x: [[judges]]")).toContain(NAME("judges"));
  });
  it("a value that is no property's is no slot, whatever its name", () => {
    expect(told("x: [judges][0]")).toContain(NAME("judges"));
    expect(told("x: (() => start)()")).toContain(NAME("start"));
    expect(told("x: { ...start }")).toContain(NAME("start"));
  });
  it("casts and parentheses are taken off inside a list as around it", () => {
    expect(told("judges: [(judges)]")).not.toContain(NAME("judges"));
    expect(told("judges: ([judges])")).not.toContain(NAME("judges"));
    expect(told("judges: [judges!]")).not.toContain(NAME("judges"));
    expect(told("judges: [judges as never] as never")).not.toContain(NAME("judges"));
    expect(told("agent: (start)")).not.toContain(NAME("start"));
    expect(told("agent: ((start))")).not.toContain(NAME("start"));
  });
});

describe("a helper that is not the framework's, and a decorator that is not a suite's, anchor nothing", () => {
  const HEAD = [
    'import { toolCall } from "@agboss/core/eval";',
    "const wrap = (value: unknown) => value;",
    "",
  ].join("\n");
  it("a framework helper inside a function of the project is not in a place of a suite", () => {
    expect(told("tools: { required: [toolCall(start, {})] }", HEAD)).not.toContain(NAME("start"));
    expect(told("tools: { required: [wrap(toolCall(start, {}))] }", HEAD)).toContain(NAME("start"));
    expect(told("tools: { required: [wrap({ agent: start })] }", HEAD)).toContain(NAME("start"));
  });

  it("a decorator of the project, or of the framework that is not a suite's or a judge's, is no place", () => {
    const text = (decorator: string) => ({
      ...suite("x: 1"),
      "eval-suites/data.ts": [
        'import { Injectable } from "@agboss/core";',
        'import { start } from "../src/start.agent.js";',
        "function other(_o: unknown) { return (_c: unknown) => undefined; }",
        decorator,
        "export class Held {}",
        "",
      ].join("\n"),
    });
    expect(said(text("@other({ agent: start })"))).toContain(NAME("start"));
    expect(said(text("@Injectable({ agent: start })"))).toContain(NAME("start"));
    expect(said(text("@other"))).not.toContain("Held is");
  });
});

describe("a suite's class is left out of its file's sweep, in a suite file only", () => {
  const BODY = "export class DeskSuite { run() { return process.cwd(); } }";
  it("the class of a suite file is the suite's own text, not the case's", () => {
    const found = staticDigestsOf(
      sourceProject({
        ...FILES,
        "eval-suites/desk.eval-suite.ts": SUITE.replace("export class DeskSuite {}", BODY),
      }),
    );
    expect(found.deferred.get("case:desk-eval-suite/refund-order-7")).toBeUndefined();
  });
  it("the class of a suite file is not another item's text when a case of another suite reads the file", () => {
    const text = (name: string, class_: string, head = ""): string =>
      SUITE.replace(/desk-eval-suite/g, name)
        .replace("export class DeskSuite {}", class_)
        .replace("@EvalSuite", `${head}@EvalSuite`);
    const found = staticDigestsOf(
      sourceProject({
        ...FILES,
        "eval-suites/desk.eval-suite.ts": text(
          "desk-eval-suite",
          "export class DeskSuite { run() { return process.cwd(); } }",
          "export const SHARED = 1;\n",
        ),
        "eval-suites/second.eval-suite.ts": text("second-eval-suite", "export class Second {}")
          .replace(
            'import { ORDER } from "./data.js";',
            'import { SHARED } from "./desk.eval-suite.js";',
          )
          .replace("{ input: ORDER }", "{ input: { text: String(SHARED) } }"),
      }),
    );
    expect([...found.deferred.keys()].filter((one) => one.includes("second-eval-suite"))).toEqual(
      [],
    );
  });
  it("a class of a stub is code like any other: only the suite classes of suite files are left out", () => {
    const text = [
      'import { Injectable } from "@agboss/core";',
      'import { Judge } from "@agboss/core";',
      '@Injectable({ name: "stub" })',
      "export class Stub { run() { return process.cwd(); } }",
      "export const ORDER = 1;",
      "",
    ].join("\n");
    expect(said({ "eval-suites/data.ts": text })).toContain("Identifier at eval-suites/data.ts:4:");
  });

  it("a suite class of a suite file with another decorator too is left out", () => {
    const text = (name: string, head: string, class_: string): string =>
      SUITE.replace(/desk-eval-suite/g, name)
        .replace("export class DeskSuite {}", class_)
        .replace("@EvalSuite", `${head}@EvalSuite`);
    const found = staticDigestsOf(
      sourceProject({
        ...FILES,
        "eval-suites/desk.eval-suite.ts": text(
          "desk-eval-suite",
          'import { Injectable } from "@agboss/core";\nexport const SHARED = 1;\n',
          "@Injectable({ name: 'twice' })\nexport class DeskSuite { run() { return process.cwd(); } }",
        ),
        "eval-suites/second.eval-suite.ts": text("second-eval-suite", "", "export class Second {}")
          .replace(
            'import { ORDER } from "./data.js";',
            'import { SHARED } from "./desk.eval-suite.js";',
          )
          .replace("{ input: ORDER }", "{ input: { text: String(SHARED) } }"),
      }),
    );
    expect([...found.deferred.keys()].filter((one) => one.includes("second-eval-suite"))).toEqual(
      [],
    );
  });

  it("a stub in a suite file is code a case of another suite reads: only the suite classes are left out", () => {
    const text = (name: string, head: string, class_: string): string =>
      SUITE.replace(/desk-eval-suite/g, name)
        .replace("export class DeskSuite {}", class_)
        .replace("@EvalSuite", `${head}@EvalSuite`);
    const found = staticDigestsOf(
      sourceProject({
        ...FILES,
        "eval-suites/desk.eval-suite.ts": text(
          "desk-eval-suite",
          'import { Injectable } from "@agboss/core";\nexport const SHARED = 1;\n@Injectable({ name: "stub" })\nexport class Stub { run() { return process.cwd(); } }\n',
          "export class DeskSuite {}",
        ),
        "eval-suites/second.eval-suite.ts": text("second-eval-suite", "", "export class Second {}")
          .replace(
            'import { ORDER } from "./data.js";',
            'import { SHARED } from "./desk.eval-suite.js";',
          )
          .replace("{ input: ORDER }", "{ input: { text: String(SHARED) } }"),
      }),
    );
    expect(
      (found.deferred.get("case:second-eval-suite/refund-order-7") ?? []).join("\n"),
    ).toContain("process is a global outside the safe list");
  });

  it("a suite class outside a suite file is code like any other, and is a problem too", () => {
    const text = [
      'import { EvalSuite } from "@agboss/core/eval";',
      '@EvalSuite({ name: "stray-eval-suite", runs: 1, cases: [] })',
      BODY.replace("DeskSuite", "Stray"),
      "export const ORDER = 1;",
      "",
    ].join("\n");
    expect(said({ "eval-suites/data.ts": text })).toContain("Identifier at eval-suites/data.ts:3:");
    // the decorator of a suite is the framework's, wherever the class stands
    expect(said({ "eval-suites/data.ts": text })).not.toContain("Decorator at");
  });
});
