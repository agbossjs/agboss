import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { registryRecordHash } from "@agboss/core/internal";
import {
  TestLedger,
  TestRegistry,
  hardwareSigner,
  itemOf,
  must,
} from "../../../agboss/tests/trust/support.js";
import { staticDigestsOf } from "../../src/eval/source-digest/static-digests.js";
import { FILES, SUITE } from "../eval/source-digest-project.js";
import { agboss, envelope } from "./agboss.js";

/**
 * #1467, ADR-0038, decision 117: `gate check --pr` holds the approvals of cases, suites and judges to the digest of their TypeScript
 * source, read as data. A pull request that changes what a case, a threshold or a judge's prompt says without a new signature fails
 * (exit 7) with none of its code run: a sentinel its suite file would write when loaded is never there.
 */

interface Pr {
  readonly trusted: string;
  readonly pr: string;
  readonly sentinel: string;
  readonly env: NodeJS.ProcessEnv;
  readonly ledger: TestLedger;
  readonly alice: ReturnType<typeof hardwareSigner>;
}

const write = (pr: string, path: string, text: string): void => {
  mkdirSync(dirname(join(pr, path)), { recursive: true });
  writeFileSync(join(pr, path), text);
};

/** A trusted checkout with the pull request's tree in `./pr`: a signed registry, and the suites' source digests signed by it. */
function workspace(files: Readonly<Record<string, string>> = {}): Pr {
  const trusted = realpathSync(mkdtempSync(join(tmpdir(), "agboss-gate-pr-source-")));
  const pr = join(trusted, "pr");
  const sentinel = join(trusted, "sentinel");
  const all = {
    ...FILES,
    "package.json": JSON.stringify({
      name: "desk",
      agboss: { application: "src/desk.application.ts" },
    }),
    "src/desk.application.ts": `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "ran");\n`,
    // a suite file whose top level would write the sentinel if anything loaded it
    "eval-suites/desk.eval-suite.ts": `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "ran");\n${SUITE}`,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) write(pr, path, text);
  const alice = hardwareSigner("alice");
  const registry = new TestRegistry(alice);
  write(pr, "signers.jsonl", registry.text);
  const env = {
    AGBOSS_SIGNERS_ROOT: registry.genesisHash,
    AGBOSS_SIGNERS_CHECKPOINT: `0:${registryRecordHash(must(registry.records[0]))}`,
  };
  const ledger = new TestLedger(registry);
  return { trusted, pr, sentinel, env, ledger, alice };
}

/** What the analyzer says of the tree now: the digests an approval of today's source signs. */
const digestsNow = (pr: string) =>
  staticDigestsOf({ root: pr, applicationFile: join(pr, "src", "desk.application.ts") });

/** Signs the source digest of every item the tree has now, then commits the tree. */
function approve(workspace: Pr): void {
  const { items, dynamicSuites } = digestsNow(workspace.pr);
  const signed = [...items].map(([id, sourceDigest]) => itemOf(id, "x", [], { sourceDigest }));
  workspace.ledger.sign(workspace.alice, signed);
  for (const [suite, sourceDigest] of dynamicSuites)
    workspace.ledger.sign(workspace.alice, [itemOf(`case:${suite}/c`, "x", [], { sourceDigest })]);
  write(workspace.pr, "eval/approvals.jsonl", workspace.ledger.text);
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", ...args], {
      cwd: workspace.pr,
      stdio: "ignore",
    });
  };
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
}

/** `gate check --pr`: its exit code and the problems it found. */
async function check(workspace: Pr, extra: readonly string[] = []) {
  const call = await agboss(
    ["gate", "check", "pull-request", "--pr", "pr", "--json", ...extra],
    workspace.trusted,
    workspace.env,
  );
  const result = envelope(call).result as {
    problems?: { code: string; message: string; file: string }[];
    checks?: string[];
  };
  return {
    code: call.code,
    problems: result.problems ?? [],
    checks: result.checks ?? [],
    ran: existsSync(workspace.sentinel),
  };
}

const found = (problems: readonly { code: string; message: string }[]) =>
  problems.map((one) => `${one.code} ${/^(\S+)/.exec(one.message)?.[1] ?? ""}`).sort();

/** The suite file as the workspace wrote it, with its text changed: the line that would write the sentinel stays. */
const suiteOf = (w: Pr, change: (text: string) => string): string =>
  `require("node:fs").writeFileSync(${JSON.stringify(w.sentinel)}, "ran");\n${change(SUITE)}`;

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
      'export const ORDER = { text: "Refund order 7" };\nprocess.exit(0);\n',
    );
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(found(run.problems)).toEqual([
      "eval.approval-stale case:desk-eval-suite/refund-order-7",
    ]);
    write(w.pr, "eval-suites/desk.eval-suite.ts", `process.exit(0);\n${SUITE}`);
    const wide = await check(w);
    expect(found(wide.problems)).toEqual(
      [
        "eval.approval-stale case:desk-eval-suite/refund-order-7",
        "eval.approval-stale case:desk-eval-suite/refund-order-8",
        "eval.approval-stale suite-policy:desk-eval-suite",
      ].sort(),
    );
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

  const nineth = (text: string): string =>
    text.replace("  ],\n})", '    { name: "refund-order-9", turns: [] },\n  ],\n})');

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

  it("a dataset (casesFrom) is refused: its records are not digested yet", async () => {
    const w = workspace({
      "eval-suites/desk.eval-suite.ts": SUITE.replace(
        "  cases: [",
        '  casesFrom: "./cases.jsonl",\n  cases: [',
      ),
    });
    approve(w);
    const run = await check(w);
    expect(run.code).toBe(7);
    expect(run.problems.map((one) => one.code)).toContain("eval.source-digest-incomplete");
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
