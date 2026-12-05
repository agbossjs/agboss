/**
 * #888: the one reader of a suite's `casesFrom` dataset (the loader's and the gate's source digest's), and the loader step that
 * adds the records to the suite's cases.
 */
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvalSuite } from "../../src/eval/index.js";
import {
  MAX_DATASET_RECORDS,
  parseDatasetRecords,
  readDatasetRecords,
} from "../../src/eval/suite/dataset-records.js";
import { evalSuiteOf } from "../../src/eval/suite/eval-suite.decorator.js";
import { loadDatasetCases } from "../../src/loader/eval-datasets.js";

class Start {
  readonly marker = "start";
}
const row = (name: string): string => JSON.stringify({ name, turns: [{ input: { text: name } }] });

const project = (files: Readonly<Record<string, string>>): string => {
  const root = mkdtempSync(join(tmpdir(), "agboss-888-core-"));
  mkdirSync(join(root, "eval-suites"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  return root;
};

describe("parseDatasetRecords: data and nothing else", () => {
  it("JSONL: a record a line, blank lines left out, a bad line named by its number", () => {
    expect(parseDatasetRecords("a.jsonl", `${row("a")}\n\n${row("b")}\r\n`)).toEqual({
      records: [JSON.parse(row("a")), JSON.parse(row("b"))],
    });
    expect(parseDatasetRecords("a.jsonl", `${row("a")}\n{oops`)).toEqual({
      problem: "line 2 is not JSON",
    });
  });

  it("YAML: one sequence of mappings; an alias, a tag, a duplicate key, a mapping are refused; a merge key merges nothing", () => {
    expect(parseDatasetRecords("a.yml", "- name: a\n- { name: b }\n")).toEqual({
      records: [{ name: "a" }, { name: "b" }],
    });
    for (const bad of [
      "- &x { name: a }\n- *x\n",
      "- !!js/function 'x'\n",
      "- name: a\n  name: b\n",
    ])
      expect(parseDatasetRecords("a.yaml", bad)).toEqual({
        problem: expect.stringContaining("not plain YAML"),
      });
    expect(parseDatasetRecords("a.yaml", "- <<: { name: a }\n")).toEqual({
      records: [{ "<<": { name: "a" } }],
    });
    expect(parseDatasetRecords("a.yaml", "name: a\n")).toEqual({
      problem: "is not a sequence of records",
    });
  });

  it("an empty or comment-only YAML is no records, as an empty JSONL is; two documents are refused (Decision 128)", () => {
    expect(parseDatasetRecords("a.yaml", "")).toEqual({ records: [] });
    expect(parseDatasetRecords("a.yaml", "# nothing yet\n")).toEqual({ records: [] });
    expect(parseDatasetRecords("a.jsonl", "\n\n")).toEqual({ records: [] });
    expect(parseDatasetRecords("a.yaml", "- name: a\n---\n- name: b\n")).toEqual({
      problem: expect.stringContaining("not plain YAML"),
    });
  });

  it("another extension, and more records than are read", () => {
    expect(parseDatasetRecords("a.csv", "x")).toEqual({ problem: "is neither JSONL nor YAML" });
    const many = Array.from({ length: MAX_DATASET_RECORDS + 1 }, () => "{}").join("\n");
    expect(parseDatasetRecords("a.jsonl", many)).toEqual({
      problem: expect.stringContaining("more than the 20000"),
    });
  });
});

describe("readDatasetRecords: a file of the project, never a link or a stranger", () => {
  it("reads a file of the project; says when it is not there, is a link, or lies outside", () => {
    const root = project({ "eval-suites/a.jsonl": row("a"), "outside.jsonl": row("o") });
    const inside = join(root, "eval-suites", "a.jsonl");
    expect(readDatasetRecords(inside, root)).toEqual({ records: [JSON.parse(row("a"))] });
    expect(readDatasetRecords(join(root, "nope.jsonl"), root)).toEqual({ problem: "is not there" });
    symlinkSync(inside, join(root, "eval-suites", "link.jsonl"));
    expect(readDatasetRecords(join(root, "eval-suites", "link.jsonl"), root)).toEqual({
      problem: "is a symbolic link",
    });
    const other = project({ "x.jsonl": row("x") });
    expect(readDatasetRecords(join(other, "x.jsonl"), root)).toEqual({
      problem: "is outside the project",
    });
    expect(readDatasetRecords(join(root, "eval-suites"), root)).toEqual({
      problem: "is not a regular file",
    });
  });
});

describe("loadDatasetCases", () => {
  const suiteOf = (casesFrom: string | readonly string[]) => {
    @EvalSuite({
      name: "desk-eval-suite",
      start: Start,
      casesFrom,
      cases: [],
    })
    class DeskEvalSuite {}
    return DeskEvalSuite;
  };

  it("adds the records to the cases written in the source, and reading again adds them once", () => {
    const root = project({
      "eval-suites/a.jsonl": `${row("a")}\n`,
      "eval-suites/b.yaml": "- name: b\n  input: { text: b }\n",
    });
    const suite = suiteOf(["./a.jsonl", "./b.yaml"]);
    const file = join(root, "eval-suites", "desk.eval-suite.ts");
    expect(evalSuiteOf(suite)?.cases.map((one) => one.name)).toEqual([]);
    loadDatasetCases(suite, file, root);
    loadDatasetCases(suite, file, root);
    expect(evalSuiteOf(suite)?.cases.map((one) => one.name)).toEqual(["a", "b"]);
    expect(evalSuiteOf(suite)?.casesFrom).toEqual(["./a.jsonl", "./b.yaml"]);
  });

  it("a dataset that cannot be read leaves the reason on the suite, naming the suite and the file and none of its text", () => {
    const root = project({ "eval-suites/a.jsonl": '{"secret":oops' });
    const file = join(root, "eval-suites", "desk.eval-suite.ts");
    const suite = suiteOf("./a.jsonl");
    loadDatasetCases(suite, file, root);
    expect(evalSuiteOf(suite)?.datasetProblem).toBe(
      "desk-eval-suite: the dataset ./a.jsonl line 1 is not JSON (casesFrom)",
    );
    expect(evalSuiteOf(suite)?.cases.map((one) => one.name)).toEqual([]);
    const absent = suiteOf("./nope.jsonl");
    loadDatasetCases(absent, file, root);
    expect(evalSuiteOf(absent)?.datasetProblem).toContain("is not there");
  });

  it("a record with no text name, and a dataset read again after it was mended", () => {
    const root = project({ "eval-suites/a.jsonl": '{"input":{"text":"x"}}\n' });
    const file = join(root, "eval-suites", "desk.eval-suite.ts");
    const suite = suiteOf("./a.jsonl");
    loadDatasetCases(suite, file, root);
    expect(evalSuiteOf(suite)?.datasetProblem).toContain("no text name");
    writeFileSync(join(root, "eval-suites", "a.jsonl"), `${row("a")}\n`);
    loadDatasetCases(suite, file, root);
    expect(evalSuiteOf(suite)?.datasetProblem).toBeUndefined();
    expect(evalSuiteOf(suite)?.cases.map((one) => one.name)).toEqual(["a"]);
  });

  it("a suite with no casesFrom is left as it is", () => {
    @EvalSuite({ name: "plain-eval-suite", start: Start, cases: [] })
    class PlainEvalSuite {}
    const before = evalSuiteOf(PlainEvalSuite);
    loadDatasetCases(PlainEvalSuite, "/x/y.eval-suite.ts", "/x");
    expect(evalSuiteOf(PlainEvalSuite)).toBe(before);
  });
});
