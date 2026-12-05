import { createHash } from "node:crypto";
import { defined } from "../analysis/project.js";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canonicalJson, sha256Hex } from "@agboss/core/internal";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { datasetCasesOf, datasetPathsOf } from "../../src/eval/source-digest/dataset-digests.js";
import type { Run } from "../../src/eval/source-digest/types.js";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";

/**
 * #1467, decision 117 rule 3: the digest of a dataset's record is its canonical text, the files it names and the cassettes — read
 * one by one, with the limit, the names and the plain-data rules each in its own words.
 */

const expressionOf = (code: string): ts.Expression => {
  const file = ts.createSourceFile("a.ts", `const x = ${code};`, ts.ScriptTarget.ES2022, true);
  const [statement] = asFixture<[ts.VariableStatement]>(file.statements);
  return defined(statement.declarationList.declarations[0]?.initializer);
};

describe("datasetPathsOf: the paths a casesFrom is written with", () => {
  it("is a path, or a list of paths written out", () => {
    expect(datasetPathsOf(expressionOf('"a.jsonl"'))).toEqual(["a.jsonl"]);
    expect(datasetPathsOf(expressionOf('("a.jsonl")'))).toEqual(["a.jsonl"]);
    expect(datasetPathsOf(expressionOf('["a.jsonl", "b.yaml"]'))).toEqual(["a.jsonl", "b.yaml"]);
    expect(datasetPathsOf(expressionOf("[]"))).toEqual([]);
  });
  it("is none for anything else, a list with one path that is not written out too", () => {
    expect(datasetPathsOf(expressionOf("path"))).toBeUndefined();
    expect(datasetPathsOf(expressionOf('["a.jsonl", path]'))).toBeUndefined();
    expect(datasetPathsOf(expressionOf('[path, "a.jsonl"]'))).toBeUndefined();
    expect(datasetPathsOf(expressionOf("{ a: 1 }"))).toBeUndefined();
  });
});

const base = realpathSync(mkdtempSync(join(tmpdir(), "agboss-1467-dataset-")));
const write = (path: string, text: string): void => {
  mkdirSync(dirname(join(base, path)), { recursive: true });
  writeFileSync(join(base, path), text);
};
const runOf = () =>
  asFixture<Run & { problems: { file: string; message: string }[] }>({
    project: { root: base },
    realRoot: base,
    problems: [],
  });

const input = (paths: readonly string[], more: { cassettes?: string[]; limit?: number } = {}) => ({
  file: "eval-suites/desk.eval-suite.ts",
  suitePath: join(base, "eval-suites", "desk.eval-suite.ts"),
  paths,
  cassettes: more.cassettes ?? [],
  limit: more.limit ?? 10,
});
const jsonl = (...records: unknown[]): string =>
  `${records.map((one) => JSON.stringify(one)).join("\n")}\n`;

describe("datasetCasesOf: the digest of each record", () => {
  it("is the sha-256 of the record's canonical text under `dataset`, joined by newlines", () => {
    write("eval-suites/a.jsonl", jsonl({ name: "one", n: 1 }, { n: 2, name: "two" }));
    const run = runOf();
    const found = datasetCasesOf(run, input(["./a.jsonl"], { cassettes: ["cassette:x"] }));
    const digest = (record: unknown): string =>
      sha256Hex(["dataset", sha256Hex(canonicalJson(record)), "cassette:x"].join("\n"));
    expect(found).toEqual([
      { name: "one", digest: digest({ name: "one", n: 1 }) },
      { name: "two", digest: digest({ n: 2, name: "two" }) },
    ]);
    expect(run.problems).toEqual([]);
  });

  it("takes the files a record names with fileFrom, at any depth, once each, in order", () => {
    write(
      "eval-suites/b.jsonl",
      jsonl({
        name: "r",
        turns: [
          { input: { fileFrom: "./z.png" } },
          [{ fileFrom: "./a.png" }, { fileFrom: "./z.png" }],
        ],
      }),
    );
    write("eval-suites/z.png", "z");
    const record = {
      name: "r",
      turns: [
        { input: { fileFrom: "./z.png" } },
        [{ fileFrom: "./a.png" }, { fileFrom: "./z.png" }],
      ],
    };
    const found = datasetCasesOf(runOf(), input(["b.jsonl"]));
    expect(found).toEqual([
      {
        name: "r",
        digest: sha256Hex(
          [
            "dataset",
            sha256Hex(canonicalJson(record)),
            "file:./a.png:absent",
            `file:./z.png:${createHash("sha256").update("z").digest("hex")}`,
          ].join("\n"),
        ),
      },
    ]);
  });

  it("is a problem for a fileFrom that is not a text, and says which record", () => {
    write("eval-suites/c.jsonl", jsonl({ name: "r", file: { fileFrom: 5 } }));
    const run = runOf();
    expect(datasetCasesOf(run, input(["c.jsonl"]))).toBeUndefined();
    expect(run.problems).toEqual([
      {
        file: "eval-suites/desk.eval-suite.ts",
        message:
          "the dataset c.jsonl names a fileFrom that is not a text, in r: its records are not digested",
      },
    ]);
  });

  it.each([
    ["a record with no name", jsonl({ n: 1 }), "has a record with no text name"],
    ["a record whose name is no text", jsonl({ name: 5 }), "has a record with no text name"],
    ["a record whose name is empty", jsonl({ name: "" }), "has a record with no text name"],
    ["a record that is null", "null\n", "has a record with no text name"],
    ["a record that is a list", '[{"name":"a"}]\n', "has a record with no text name"],
    ["two records of one name", jsonl({ name: "a" }, { name: "a" }), "has two records named a"],
    ["a line that is not JSON", "{\n", "line 1 is not JSON"],
  ])("is a problem for %s", (_name, text, why) => {
    write("eval-suites/d.jsonl", text);
    const run = runOf();
    expect(datasetCasesOf(run, input(["d.jsonl"]))).toBeUndefined();
    expect(run.problems).toEqual([
      {
        file: "eval-suites/desk.eval-suite.ts",
        message: `the dataset d.jsonl ${why}: its records are not digested`,
      },
    ]);
  });

  it("is a problem for a record that is no plain data, and says which", () => {
    write("eval-suites/e.yaml", "- name: odd\n  value: .inf\n");
    const run = runOf();
    expect(datasetCasesOf(run, input(["e.yaml"]))).toBeUndefined();
    expect(run.problems.map((one) => one.message)).toEqual([
      "the dataset e.yaml has a record that is not plain data, odd: its records are not digested",
    ]);
  });

  it("holds the datasets together to the limit: the limit is allowed, one more is not", () => {
    write("eval-suites/f1.jsonl", jsonl({ name: "a" }, { name: "b" }));
    write("eval-suites/f2.jsonl", jsonl({ name: "c" }));
    expect(datasetCasesOf(runOf(), input(["f1.jsonl", "f2.jsonl"], { limit: 3 }))?.length).toBe(3);
    const run = runOf();
    expect(datasetCasesOf(run, input(["f1.jsonl", "f2.jsonl"], { limit: 2 }))).toBeUndefined();
    expect(run.problems.map((one) => one.message)).toEqual([
      "the dataset f2.jsonl has more than the 2 records the gate reads: its records are not digested",
    ]);
  });

  it("is a problem for a name two datasets share, and for a dataset that is not there", () => {
    write("eval-suites/g1.jsonl", jsonl({ name: "a" }));
    write("eval-suites/g2.jsonl", jsonl({ name: "a" }));
    const run = runOf();
    expect(datasetCasesOf(run, input(["g1.jsonl", "g2.jsonl"]))).toBeUndefined();
    expect(run.problems[0]?.message).toBe(
      "the dataset g2.jsonl has two records named a: its records are not digested",
    );
    const missing = runOf();
    expect(datasetCasesOf(missing, input(["nowhere.jsonl"]))).toBeUndefined();
    expect(missing.problems).toHaveLength(1);
  });
});
