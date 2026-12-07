import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, link, SUITE, sourceProject } from "./source-digest-project.js";

/**
 * #888, #1467, decision 117 rule 3: the records of a `casesFrom` dataset are data. Each has a digest of its own (its canonical
 * text, the files it names, the suite's cassettes); the file's path, the order of its rows and its formatting change nothing
 * (#1466 AC2); a row added on a branch changes no other item (#1467 AC12); a row changed, removed or added is seen.
 */

const row = (name: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ name, turns: [{ input: { text: name } }], ...extra });

const DATASET = [row("a"), row("b"), row("c")].join("\n") + "\n";

/** The suite reading its cases from `path` alone (no inline case). */
const suiteFrom = (path: string, from = `"${path}"`): string =>
  SUITE.replace(/ {2}cases: \[[\s\S]*?\n {2}\],\n/, `  casesFrom: ${from},\n`);

const digestsOf = (files: Readonly<Record<string, string>> = {}, path = "./cases.jsonl") => {
  const project = sourceProject({
    ...FILES,
    "eval-suites/desk.eval-suite.ts": suiteFrom(path),
    "eval-suites/cases.jsonl": DATASET,
    ...files,
  });
  const found = staticDigestsOf({
    root: project.root,
    applicationFile: project.applicationFile,
  });
  return { project, ...found };
};

const caseIds = (found: ReturnType<typeof digestsOf>): string[] =>
  [...found.items.keys()].filter((id) => id.startsWith("case:")).sort();

const messages = (found: ReturnType<typeof digestsOf>): string[] =>
  found.problems.map((one) => one.message);

describe("a dataset gives each of its records a digest of its own", () => {
  const found = digestsOf();

  it("one case per record, no problem", () => {
    expect(found.problems).toEqual([]);
    expect(caseIds(found)).toEqual([
      "case:desk-eval-suite/a",
      "case:desk-eval-suite/b",
      "case:desk-eval-suite/c",
    ]);
    expect(new Set([...found.items.values()]).size).toBe(found.items.size);
  });

  it("a row changed moves that case alone; removed, it is gone; added, it is new", () => {
    const edited = digestsOf({
      "eval-suites/cases.jsonl": [row("a"), row("b", { tier: "full" }), row("c")].join("\n"),
    });
    const moved = [...found.items.keys()].filter(
      (id) => found.items.get(id) !== edited.items.get(id),
    );
    expect(moved).toEqual(["case:desk-eval-suite/b"]);
    const removed = digestsOf({ "eval-suites/cases.jsonl": [row("a"), row("c")].join("\n") });
    expect(removed.items.has("case:desk-eval-suite/b")).toBe(false);
    expect(removed.items.get("case:desk-eval-suite/a")).toBe(
      found.items.get("case:desk-eval-suite/a"),
    );
    const added = digestsOf({ "eval-suites/cases.jsonl": `${DATASET}${row("d")}\n` });
    expect(added.items.has("case:desk-eval-suite/d")).toBe(true);
    expect(added.items.get("case:desk-eval-suite/a")).toBe(
      found.items.get("case:desk-eval-suite/a"),
    );
  });

  it("the suite's policy does not move when a row does", () => {
    const edited = digestsOf({ "eval-suites/cases.jsonl": DATASET.replace('"b"', '"b2"') });
    const id = "suite-policy:desk-eval-suite";
    expect(edited.items.get(id)).toBe(found.items.get(id));
  });

  it("reordering the rows, the key order and the whitespace change nothing (#1466 AC2)", () => {
    const shuffled = digestsOf({
      "eval-suites/cases.jsonl": `\n${[row("c"), row("a"), row("b")].join("\n\n")}\n`,
    });
    expect([...shuffled.items].sort()).toEqual([...found.items].sort());
    const keys = digestsOf({
      "eval-suites/cases.jsonl": [
        '{ "turns": [ { "input": { "text": "a" } } ], "name": "a" }',
        row("b"),
        row("c"),
      ].join("\r\n"),
    });
    expect([...keys.items].sort()).toEqual([...found.items].sort());
  });

  it("moving the file, and naming it differently, change nothing (#1466 AC2)", () => {
    const moved = digestsOf(
      { "eval-suites/cases/desk.jsonl": DATASET, "eval-suites/cases.jsonl": "x" },
      "./cases/desk.jsonl",
    );
    expect(moved.problems).toEqual([]);
    expect([...moved.items].sort()).toEqual([...found.items].sort());
  });

  it("two branches that each add a row leave the other's rows alone (#1467 AC12)", () => {
    const left = digestsOf({ "eval-suites/cases.jsonl": `${DATASET}${row("left")}\n` });
    const right = digestsOf({ "eval-suites/cases.jsonl": `${DATASET}${row("right")}\n` });
    for (const id of caseIds(found))
      expect([left.items.get(id), right.items.get(id)]).toEqual([
        found.items.get(id),
        found.items.get(id),
      ]);
  });

  it("YAML (a sequence of records) gives the digests JSONL does", () => {
    const yaml = digestsOf(
      {
        "eval-suites/cases.yaml": [
          "- name: a",
          "  turns: [{ input: { text: a } }]",
          "- { name: b, turns: [ { input: { text: b } } ] }",
          "- name: c",
          "  turns:",
          "    - input:",
          "        text: c",
          "",
        ].join("\n"),
      },
      "./cases.yaml",
    );
    expect(yaml.problems).toEqual([]);
    expect([...yaml.items].sort()).toEqual([...found.items].sort());
  });

  it("the files a record names are digested as a set: the order of its fileFrom keys changes nothing", () => {
    const two = { a: { fileFrom: "./a.pdf" }, b: { fileFrom: "./b.pdf" } };
    const files = { "eval-suites/a.pdf": "A", "eval-suites/b.pdf": "B" };
    const one = digestsOf({ ...files, "eval-suites/cases.jsonl": row("x", two) });
    const other = digestsOf({
      ...files,
      "eval-suites/cases.jsonl": row("x", { b: two.b, a: two.a }),
    });
    expect(one.problems).toEqual([]);
    expect(other.items.get("case:desk-eval-suite/x")).toBe(one.items.get("case:desk-eval-suite/x"));
  });

  it("an empty dataset is no cases and no problem (their approvals are orphaned)", () => {
    const empty = digestsOf({ "eval-suites/cases.jsonl": "" });
    expect(empty.problems).toEqual([]);
    expect(caseIds(empty)).toEqual([]);
  });

  it("a list of datasets gives the cases of each", () => {
    const project = sourceProject({
      ...FILES,
      "eval-suites/desk.eval-suite.ts": suiteFrom("", '["./one.jsonl", "./two.jsonl"]'),
      "eval-suites/one.jsonl": row("a"),
      "eval-suites/two.jsonl": row("b"),
    });
    const both = staticDigestsOf({ root: project.root, applicationFile: project.applicationFile });
    expect(both.problems).toEqual([]);
    expect([...both.items.keys()].filter((id) => id.startsWith("case:")).sort()).toEqual([
      "case:desk-eval-suite/a",
      "case:desk-eval-suite/b",
    ]);
  });
});

describe("what a record reads is part of its digest", () => {
  it("a file it names with fileFrom, and a cassette of the suite", () => {
    const named = {
      "eval-suites/cases.jsonl": [row("a", { attach: { fileFrom: "./inv.pdf" } }), row("b")].join(
        "\n",
      ),
      "eval-suites/inv.pdf": "v1",
    };
    const before = digestsOf(named);
    expect(before.problems).toEqual([]);
    const after = digestsOf({ ...named, "eval-suites/inv.pdf": "v2" });
    expect(after.items.get("case:desk-eval-suite/a")).not.toBe(
      before.items.get("case:desk-eval-suite/a"),
    );
    expect(after.items.get("case:desk-eval-suite/b")).toBe(
      before.items.get("case:desk-eval-suite/b"),
    );
    const cassetted = (text: string) =>
      digestsOf({
        "eval-suites/desk.eval-suite.ts": suiteFrom("./cases.jsonl").replace(
          "  runs: 1,",
          '  runs: 1,\n  toolCassette: "./tools.cassette.json",',
        ),
        "eval-suites/tools.cassette.json": text,
      });
    const one = cassetted("{}");
    const two = cassetted('{"x":1}');
    for (const id of caseIds(one)) expect(two.items.get(id)).not.toBe(one.items.get(id));
  });
});

describe("what is not plain data in the dataset is a problem, never a quiet digest", () => {
  const refused = (files: Record<string, string>, path?: string) => {
    const found = digestsOf(files, path);
    expect(caseIds(found)).toEqual([]);
    return messages(found);
  };

  it("a dataset that is not there, a link, one outside the project, a path that is not a literal", () => {
    expect(refused({ "eval-suites/cases.jsonl": "x" }, "./nope.jsonl")[0]).toContain(
      "is not there",
    );
    const project = sourceProject({
      ...FILES,
      "eval-suites/desk.eval-suite.ts": suiteFrom("./cases.jsonl"),
      "eval-suites/real.jsonl": DATASET,
    });
    link(project.root, "eval-suites/cases.jsonl", join(project.root, "eval-suites", "real.jsonl"));
    const linked = staticDigestsOf({
      root: project.root,
      applicationFile: project.applicationFile,
    });
    expect(linked.problems.map((one) => one.message)[0]).toContain("is a symbolic link");
    expect(refused({}, "../../../etc/passwd.jsonl")[0]).toContain("outside the project");
    const computed = digestsOf({
      "eval-suites/desk.eval-suite.ts": suiteFrom("", "PATH").replace(
        "@EvalSuite",
        'const PATH = "./cases.jsonl";\n@EvalSuite',
      ),
    });
    expect(messages(computed)).toEqual([
      expect.stringContaining("casesFrom is not a string literal"),
    ]);
  });

  it("a file that is neither JSONL nor YAML, a line that is not JSON, a record with no name or a name twice", () => {
    expect(refused({ "eval-suites/cases.csv": "a,b" }, "./cases.csv")[0]).toContain(
      "neither JSONL nor YAML",
    );
    expect(refused({ "eval-suites/cases.jsonl": `${row("a")}\n{oops` })[0]).toContain(
      "line 2 is not JSON",
    );
    expect(refused({ "eval-suites/cases.jsonl": `${row("a")}\n{"turns":[]}` })[0]).toContain(
      "no text name",
    );
    expect(refused({ "eval-suites/cases.jsonl": `${row("a")}\n[1]` })[0]).toContain("no text name");
    expect(
      refused({ "eval-suites/cases.jsonl": `${row("a")}\n${row("a", { x: 1 })}` })[0],
    ).toContain("two records named a");
    expect(refused({ "eval-suites/cases.jsonl": row("a", { fileFrom: 3 }) })[0]).toContain(
      "fileFrom that is not a text",
    );
  });

  it("YAML with an alias, a merge key, a duplicate key, or not a sequence", () => {
    const yaml = (text: string) => refused({ "eval-suites/cases.yaml": text }, "./cases.yaml")[0];
    expect(yaml("- &x { name: a }\n- *x\n")).toContain("not plain YAML");
    expect(yaml("- name: a\n  name: b\n")).toContain("not plain YAML");
    expect(yaml("name: a\n")).toContain("not a sequence");
    expect(yaml("- !!js/function 'x'\n")).toContain("not plain YAML");
  });

  it("a dataset bigger than the gate reads", () => {
    const lines = Array.from({ length: 20_001 }, (_, i) => `{"name":"n${String(i)}"}`).join("\n");
    expect(refused({ "eval-suites/cases.jsonl": lines })[0]).toContain("more than the 20000");
  });

  it("a dataset of 20000 records is digested, each its own, and the same on a second read", () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => row(`n${String(i)}`)).join("\n");
    const big = digestsOf({ "eval-suites/cases.jsonl": rows });
    expect(big.problems).toEqual([]);
    expect(caseIds(big)).toHaveLength(20_000);
    const again = digestsOf({ "eval-suites/cases.jsonl": rows });
    expect([...again.items.values()].sort()).toEqual([...big.items.values()].sort());
  });

  it("a case of the same name in the dataset and in the source", () => {
    const project = sourceProject({
      ...FILES,
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "  cases: [",
        '  casesFrom: "./c.jsonl",\n  cases: [',
      ),
      "eval-suites/c.jsonl": row("refund-order-7"),
    });
    const both = staticDigestsOf({ root: project.root, applicationFile: project.applicationFile });
    expect(both.problems.map((one) => one.message)).toEqual([
      expect.stringContaining("in its dataset and in its source"),
    ]);
  });

  it("a dataset is only read, never loaded: JSON that names code does nothing", () => {
    expect(
      digestsOf({ "eval-suites/cases.jsonl": row("a", { run: "process.exit(1)" }) }).problems,
    ).toEqual([]);
  });
});
