import { describe, expect, it } from "vitest";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, SUITE, sourceProject } from "./source-digest-project.js";

/**
 * The digests of a small project, pinned (#1467). A digest is a signed value: a change of what it is made of (the domain
 * of each kind, the order of the parts, the separators, the text of the closure) re-signs every item of every project, and is
 * made on purpose, here and in the changelog, never by a refactor. The values are of the files of `source-digest-project.ts`.
 */

const run = (files: Record<string, string>) =>
  staticDigestsOf(sourceProject({ ...FILES, ...files }));

describe("the digests of the project of the tests", () => {
  it("a policy, two cases written out and a judge", () => {
    expect(Object.fromEntries(run({}).items)).toEqual({
      "suite-policy:desk-eval-suite":
        "1fa4caa5277fd85b71b0742c12fc2769c8f6774c3df130bb1cf45bda12cb3e07",
      "case:desk-eval-suite/refund-order-7":
        "a52799342b336d411a6223251b531d1183456c8c82ee0550d487515f69dae814",
      "case:desk-eval-suite/refund-order-8":
        "6d5e057934dd77947ad31335efb4e1e6309720517761428bff2bc66ee73460d4",
      "judge:quality-judge": "e51df2ad8543c1e4daa9e5a677c2496f4a8ef7fcec01a915d978d7bfdcf6e7c8",
    });
  });

  it("a suite whose cases are built: the digest of the whole class", () => {
    const found = run({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        /cases: \[[\s\S]*?\n {2}\],/,
        "cases: buildCases(),",
      ).replace("import { ORDER }", 'import { buildCases } from "./build.js";\nimport { ORDER }'),
      "eval-suites/build.ts": "export const buildCases = () => [];\n",
    });
    expect(Object.fromEntries(found.items)).toEqual({
      "suite-policy:desk-eval-suite":
        "fec0eb58eef5b39c659e520678935b5e48beaffd4fe0fc760d697f8217863365",
      "judge:quality-judge": "e51df2ad8543c1e4daa9e5a677c2496f4a8ef7fcec01a915d978d7bfdcf6e7c8",
    });
    expect(Object.fromEntries(found.dynamicSuites)).toEqual({
      "desk-eval-suite": "384667d3e7569ce79d292e8937b372621c8642b4c5670726281717c43eacbb17",
    });
  });

  it("with a tool cassette, a model cassette, an attached file and judge fixtures", () => {
    const found = run({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "  runs: 1,",
        '  runs: 1,\n  toolCassette: "./t.json",\n  modelCassette: { dir: "./snap" },',
      )
        .replace('{ text: "Refund 8" }', '{ text: "Refund 8", receipt: fileFrom("./r.png") }')
        .replace("{ EvalSuite }", "{ EvalSuite, fileFrom }"),
      "eval-suites/t.json": "{}",
      "eval-suites/snap/desk-eval-suite.cassette.json": "[]",
      "eval-suites/r.png": "x",
      "eval-suites/judges/quality-judge.fixtures.jsonl": '{"id":"a","kind":"mustPass"}\n',
    });
    expect(found.problems).toEqual([]);
    expect(Object.fromEntries(found.items)).toEqual({
      "suite-policy:desk-eval-suite":
        "c249f06a85a3df3b795e966ec5978331336ceeb05c1e8b010b911b641daff76e",
      "case:desk-eval-suite/refund-order-7":
        "ce254d3922d5d7ac798440a888a799a6d622586a674387255b999a383dfcb0c4",
      "case:desk-eval-suite/refund-order-8":
        "c993544193a950ce553011969fe4920c91d50275c6392f0dfc7d0621054479cf",
      "judge:quality-judge": "033976eba40084eb50387f268fcc3eed07ad282ed3944491f7d6c09f6fe0f30a",
    });
  });
});
