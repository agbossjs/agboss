import { describe, expect, it } from "vitest";
import { SUITE } from "../eval/source-digest-project.js";
import { approve, check, found, write, workspace } from "./gate-pr-workspace.js";

/**
 * #888, #1467, decision 117 rule 3: `gate check --pr` holds the approvals of the records of a `casesFrom` dataset to their digest.
 * A row changed or removed with no new signature fails (exit 7); a row added, the file moved, the rows reordered do not; none of it runs.
 */

const row = (name: string, text = name): string =>
  JSON.stringify({ name, turns: [{ input: { text } }] });
const SUITE_FROM = (path: string): string =>
  SUITE.replace(/ {2}cases: \[[\s\S]*?\n {2}\],\n/, `  casesFrom: "${path}",\n`);
const DATASET = `${row("a")}\n${row("b")}\n`;

const dataset = () =>
  workspace({
    "eval-suites/desk.eval-suite.ts": SUITE_FROM("./cases.jsonl"),
    "eval-suites/cases.jsonl": DATASET,
  });

describe("gate check --pr over a casesFrom dataset", () => {
  it("a tree whose rows were signed passes", async () => {
    const w = dataset();
    approve(w);
    const run = await check(w);
    expect(run.problems).toEqual([]);
    expect(run.code).toBe(0);
    expect(run.ran).toBe(false);
  });

  it("a row changed fails that row's case alone", async () => {
    const w = dataset();
    approve(w);
    write(w.pr, "eval-suites/cases.jsonl", `${row("a", "evil")}\n${row("b")}\n`);
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(found(run.problems)).toEqual(["eval.approval-stale case:desk-eval-suite/a"]);
  });

  it("a row removed with no retirement is orphaned", async () => {
    const w = dataset();
    approve(w);
    write(w.pr, "eval-suites/cases.jsonl", `${row("a")}\n`);
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(found(run.problems)).toEqual(["eval.approval-orphaned case:desk-eval-suite/b"]);
  });

  it("a row added is unsigned once there is a baseline", async () => {
    const w = dataset();
    approve(w);
    write(w.pr, "eval-suites/baselines/desk-eval-suite.baseline.json", "{}");
    write(w.pr, "eval-suites/cases.jsonl", `${DATASET}${row("c")}\n`);
    const run = await check(w);
    expect(found(run.problems)).toEqual([
      "eval.approval-unsigned case:desk-eval-suite/c",
      "eval.approval-unsigned project-policy",
    ]);
  });

  it("the file moved and its rows reordered: the pull request passes (#1466 AC2)", async () => {
    const w = dataset();
    approve(w);
    write(w.pr, "eval-suites/cases.jsonl", "");
    write(w.pr, "eval-suites/data/desk.jsonl", `${row("b")}\n\n${row("a")}\n`);
    write(w.pr, "eval-suites/desk.eval-suite.ts", SUITE_FROM("./data/desk.jsonl"));
    const run = await check(w);
    // the policy names the suite's fields but casesFrom; the move is invisible to it
    expect(run.problems).toEqual([]);
    expect(run.code).toBe(0);
  });

  it("a dataset emptied orphans every row it had", async () => {
    const w = dataset();
    approve(w);
    write(w.pr, "eval-suites/cases.jsonl", "");
    const run = await check(w);
    expect(run.code).toBe(7);
  });
});
