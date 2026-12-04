import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { itemOf } from "../../../agboss/tests/trust/support.js";
import { FILES, SUITE } from "../eval/source-digest-project.js";
import { check, found, suiteOf, write, workspace, approve } from "./gate-pr-workspace.js";

/**
 * #1467, ADR-0038, decision 117: `gate check --pr` holds the approvals of cases, suites and judges to the digest of their TypeScript
 * source, read as data. A pull request that changes what a case, a threshold or a judge's prompt says without a new signature fails
 * (exit 7) with none of its code run: a sentinel its suite file would write when loaded is never there.
 */

describe("gate check --pr holds the approvals of cases, suites and judges to their source digest", () => {
  it("a tree whose items were all signed over their source passes, and loads none of it", async () => {
    const workspaceOf = workspace();
    approve(workspaceOf);
    const run = await check(workspaceOf);
    expect(run.problems.map((one) => one.code)).toEqual([]);
    expect(run.code).toBe(0);
    expect(run.checks).toContain("approvals");
    expect(run.ran).toBe(false);
  });

  it("a case's expectation changed with no new signature fails, for that case alone; nothing ran", async () => {
    const w = workspace();
    approve(w);
    write(
      w.pr,
      "eval-suites/desk.eval-suite.ts",
      suiteOf(w, (text) => text.replace('status: "finished"', 'status: "failed"')),
    );
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(found(run.problems)).toEqual([
      "eval.approval-stale case:desk-eval-suite/refund-order-7",
    ]);
    expect(run.ran).toBe(false);
  });

  it("a suite's threshold changed fails the suite's policy, not its cases", async () => {
    const w = workspace();
    approve(w);
    write(
      w.pr,
      "eval-suites/desk.eval-suite.ts",
      suiteOf(w, (text) => text.replace("runs: 1", "runs: 5")),
    );
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(found(run.problems)).toEqual(["eval.approval-stale suite-policy:desk-eval-suite"]);
    expect(run.ran).toBe(false);
  });

  it("a judge's prompt FILE, its threshold or its code changed fails the judge", async () => {
    for (const [path, text] of [
      ["src/quality.prompt.md", "Is the refund rude?\n"],
      ["src/quality.judge.ts", (FILES["src/quality.judge.ts"] ?? "").replace("0.8", "0.1")],
    ] as const) {
      const w = workspace();
      approve(w);
      write(w.pr, path, text);
      const run = await check(w);
      expect(run.code).toBe(7);
      expect(found(run.problems)).toEqual(["eval.approval-stale judge:quality-judge"]);
      expect(run.ran).toBe(false);
    }
  });

  it("a helper in another file a case reads is changed: that case fails", async () => {
    const w = workspace();
    approve(w);
    write(w.pr, "eval-suites/data.ts", 'export const ORDER = { text: "Refund everything" };\n');
    const run = await check(w);
    expect(found(run.problems)).toEqual([
      "eval.approval-stale case:desk-eval-suite/refund-order-7",
    ]);
  });

  it("top-level code added to the suite's file fails every item of the file", async () => {
    const w = workspace();
    approve(w);
    write(
      w.pr,
      "eval-suites/data.ts",
      'export const ORDER = { text: "Refund order 7" };\nconsole.log("x");\n',
    );
    // top-level code is outside the subset: the cases that read the file are deferred, never passed on the old digest
    const run = await check(w);
    expect(run.code).toBe(0);
    expect(run.deferredItems.map((one) => one.itemId)).toEqual([
      "case:desk-eval-suite/refund-order-7",
    ]);
    write(w.pr, "eval-suites/desk.eval-suite.ts", `console.log("x");\n${SUITE}`);
    const wide = await check(w);
    expect(wide.code).toBe(0);
    expect(wide.deferredItems.map((one) => one.itemId).sort()).toEqual([
      "case:desk-eval-suite/refund-order-7",
      "case:desk-eval-suite/refund-order-8",
      "suite-policy:desk-eval-suite",
    ]);
  });

  it("a bug fix in the code under test (src/) re-signs nothing: the pull request passes", async () => {
    const w = workspace();
    approve(w);
    write(w.pr, "src/helper.ts", 'export const helper = () => "fixed";\n');
    write(
      w.pr,
      "src/refunds.agent.ts",
      (FILES["src/refunds.agent.ts"] ?? "").replace("helper()", "helper() + 1"),
    );
    const run = await check(w);
    expect(run.problems).toEqual([]);
    expect(run.code).toBe(0);
  });

  it("a case added is a draft, the others stay approved; a case removed with no retirement is orphaned", async () => {
    const w = workspace();
    approve(w);
    write(w.pr, "eval-suites/desk.eval-suite.ts", suiteOf(w, nineth));
    const added = await check(w);
    // no baseline yet: an unsigned item counts with a notice, it does not fail the gate
    expect(added.problems.map((one) => one.code)).toEqual([]);
    expect(added.code).toBe(0);
    write(
      w.pr,
      "eval-suites/desk.eval-suite.ts",
      suiteOf(w, (text) => text.replace(/ {4}\{ name: "refund-order-8"[^\n]*\n/, "")),
    );
    const removed = await check(w);
    expect(found(removed.problems)).toEqual([
      "eval.approval-orphaned case:desk-eval-suite/refund-order-8",
    ]);
  });

  it("with a baseline, an unsigned item is an error", async () => {
    const w = workspace();
    approve(w);
    write(w.pr, "eval-suites/baselines/desk-eval-suite.baseline.json", "{}");
    write(w.pr, "eval-suites/desk.eval-suite.ts", suiteOf(w, nineth));
    const run = await check(w);
    expect(found(run.problems)).toEqual([
      "eval.approval-unsigned case:desk-eval-suite/refund-order-9",
      "eval.approval-unsigned project-policy",
    ]);
  });
});

const nineth = (text: string): string =>
  text.replace("  ],\n})", '    { name: "refund-order-9", turns: [] },\n  ],\n})');

describe("an item that leaves the declarative subset (Decision 125)", () => {
  const OUT = "export const ORDER = { text: String(process.pid) };\n";

  it("an approved case whose code now has a construct outside the subset is deferred with approved-source-left-subset, first", async () => {
    const w = workspace();
    approve(w);
    write(w.pr, "eval-suites/data.ts", OUT);
    const run = await check(w);
    expect(run.code).toBe(0);
    expect(run.problems).toEqual([]);
    expect(run.deferredItems[0]).toMatchObject({
      itemId: "case:desk-eval-suite/refund-order-7",
      code: "eval.approved-source-left-subset",
    });
    expect(run.deferredItems[0]?.reason).toContain("Identifier at eval-suites/data.ts:1:");
    expect(run.deferredItems.map((one) => one.itemId)).toEqual(
      expect.arrayContaining(["case:desk-eval-suite/refund-order-7"]),
    );
  });

  it("a deferred item that is unsigned still fails the gate when the project has a baseline", async () => {
    const w = workspace();
    approve(w);
    write(w.pr, "eval-suites/baselines/desk-eval-suite.baseline.json", "{}");
    write(w.pr, "eval-suites/desk.eval-suite.ts", suiteOf(w, nineth));
    write(w.pr, "eval-suites/data.ts", OUT);
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(found(run.problems)).toContain(
      "eval.approval-unsigned case:desk-eval-suite/refund-order-9",
    );
    expect(run.deferredItems.length).toBeGreaterThan(0);
  });

  it("a deferred item with two approved heads is a fork: exit 7", async () => {
    const w = workspace();
    approve(w);
    w.ledger.sign(w.alice, [
      itemOf("case:desk-eval-suite/refund-order-7", "y", [], { sourceDigest: "f".repeat(64) }),
    ]);
    write(w.pr, "eval/approvals.jsonl", w.ledger.text);
    write(w.pr, "eval-suites/data.ts", OUT);
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(found(run.problems)).toContain(
      "eval.approval-forked case:desk-eval-suite/refund-order-7",
    );
  });
});

describe("cases that are not written out: fail closed", () => {
  const dynamic = (builder: string) =>
    workspace({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        /cases: \[[\s\S]*?\n {2}\],/,
        "cases: buildCases(),",
      ).replace("import { ORDER }", 'import { buildCases } from "./build.js";\nimport { ORDER }'),
      "eval-suites/build.ts": builder,
    });

  it("a change to the function that builds them, in another file, fails every case the ledger names", async () => {
    const w = dynamic("export const buildCases = () => [];\n");
    approve(w);
    expect((await check(w)).code).toBe(0);
    write(w.pr, "eval-suites/build.ts", "export const buildCases = () => [{ name: 'evil' }];\n");
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(found(run.problems)).toEqual(["eval.approval-stale case:desk-eval-suite/c"]);
  });
});

describe("what an approval without a source digest, a fork and a forged digest do", () => {
  it("a head with no source digest (signed by an older tool) is stale at once", async () => {
    const w = workspace();
    w.ledger.sign(w.alice, [itemOf("judge:quality-judge", "x", [])]);
    write(w.pr, "eval/approvals.jsonl", w.ledger.text);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: w.pr });
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(found(run.problems)).toEqual(["eval.approval-stale judge:quality-judge"]);
  });

  it("two heads of one item are a fork, a baseline's waivers included", async () => {
    const w = workspace();
    approve(w);
    w.ledger.sign(w.alice, [
      itemOf("baseline:desk-eval-suite", "w1", [], { changeKind: "waiver" as never }),
    ]);
    w.ledger.sign(w.alice, [
      itemOf("baseline:desk-eval-suite", "w2", [], { changeKind: "waiver" as never }),
    ]);
    write(w.pr, "eval/approvals.jsonl", w.ledger.text);
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(found(run.problems)).toEqual(["eval.approval-forked baseline:desk-eval-suite"]);
  });

  it("a ledger whose source digest was edited by hand does not verify: nothing is approved", async () => {
    const w = workspace();
    approve(w);
    const forged = w.ledger.text.replace(
      /"sourceDigest":"([0-9a-f])/g,
      (_m, c: string) => `"sourceDigest":"${c === "0" ? "1" : "0"}`,
    );
    write(w.pr, "eval/approvals.jsonl", forged);
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(run.problems.some((one) => one.code === "eval.approval-signature-invalid")).toBe(true);
  });
});
