/** #867: where coverage reads what the suites showed: run artifacts inside the working directory, and the suites' baselines. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionStatus } from "@agboss/core";
import { CheckStatus, EvalCheckKind, EvalTier } from "@agboss/core/eval";
import { usd } from "@agboss/core/units";
import { afterEach, describe, expect, it } from "vitest";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import type { CommandContext } from "../../src/cli/context.js";
import { compactBaselineSchema } from "../../src/eval/baseline-schema.js";
import { compactCaseOf } from "../../src/eval/baseline-compact.js";
import {
  artifactEvidenceOf,
  baselineEvidenceOf,
  evidenceOf,
  reportFilesOf,
} from "../../src/eval/node-coverage/sources.js";
import { artifactOf, caseOf as reportedCase } from "../eval-html/artifacts.js";
import { baselineOf, caseOf, sectionOf } from "../eval/baseline-fixtures.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function projectDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agboss-coverage-sources-"));
  folders.push(dir);
  return dir;
}

const contextOf = (cwd: string, values: Record<string, string> = {}): CommandContext =>
  asFixture<CommandContext>({ values, io: { cwd }, command: "eval coverage" });

const runOf = (suite: string) => ({
  ...artifactOf([
    reportedCase("a-case", [
      {
        run: 1,
        threadId: "t",
        passed: true,
        checks: [{ check: "trajectory", kind: EvalCheckKind.Tools, status: CheckStatus.Passed }],
        executionUsd: usd(0.1),
        judgeUsd: usd(0),
        totalUsd: usd(0.1),
      },
    ]),
  ]),
  suite,
});

const write = (dir: string, file: string, value: unknown): string => {
  const path = join(dir, file);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
};

describe("eval coverage: run artifacts", () => {
  it("reads the files a glob names, in order, inside the working directory", () => {
    const dir = projectDir();
    write(dir, "runs/b.run.json", runOf("b-eval-suite"));
    write(dir, "runs/a.run.json", runOf("a-eval-suite"));
    write(dir, "runs/skip.txt", "x");
    const files = reportFilesOf(contextOf(dir), "runs/*.run.json");
    expect(files.map((one) => one.slice(dir.length + 1))).toEqual([
      "runs/a.run.json",
      "runs/b.run.json",
    ]);
    const evidence = artifactEvidenceOf(contextOf(dir), files);
    expect(evidence.map((one) => [one.suite, one.source, one.file])).toEqual([
      ["a-eval-suite", "run-artifact", "runs/a.run.json"],
      ["b-eval-suite", "run-artifact", "runs/b.run.json"],
    ]);
    expect(Object.keys(evidence[0]?.cases ?? {})).toEqual(["a-case"]);
  });

  it("matches * and ? inside a name and ** at any depth, never a folder, and follows no link as a folder", () => {
    const dir = projectDir();
    write(dir, "runs/a1.run.json", runOf("a-eval-suite"));
    write(dir, "runs/a2.run.json", runOf("b-eval-suite"));
    write(dir, "runs/deep/er/a3.run.json", runOf("c-eval-suite"));
    write(dir, "runs/a1.txt", "x");
    write(dir, "a+b.run.json", runOf("d-eval-suite"));
    mkdirSync(join(dir, "runs", "folder.run.json"));
    const shown = (pattern: string): string[] =>
      reportFilesOf(contextOf(dir), pattern).map((one) => one.slice(dir.length + 1));
    expect(shown("runs/a?.run.json")).toEqual(["runs/a1.run.json", "runs/a2.run.json"]);
    expect(shown("runs/*.run.json")).toEqual(["runs/a1.run.json", "runs/a2.run.json"]);
    expect(shown("runs/**/*.run.json")).toEqual([
      "runs/a1.run.json",
      "runs/a2.run.json",
      "runs/deep/er/a3.run.json",
    ]);
    expect(shown("**/a3.run.json")).toEqual(["runs/deep/er/a3.run.json"]);
    expect(shown("./runs/a1.*")).toEqual(["runs/a1.run.json", "runs/a1.txt"]);
    // a character that means something to a pattern engine is a character here
    expect(shown("a+b.run.json")).toEqual(["a+b.run.json"]);
    expect(() => reportFilesOf(contextOf(dir), "a.b.run.json")).toThrow("no run artifact matches");
    expect(() => reportFilesOf(contextOf(dir), "runs/**")).toThrow("no run artifact matches");
    const outside = projectDir();
    write(outside, "x/a.run.json", runOf("e-eval-suite"));
    symlinkSync(join(outside, "x"), join(dir, "linked"));
    expect(() => reportFilesOf(contextOf(dir), "linked/*.run.json")).toThrow(
      "no run artifact matches",
    );
  });

  it("refuses an absolute glob, a parent folder, no match and a link that leaves the directory", () => {
    const dir = projectDir();
    const outside = projectDir();
    write(outside, "evil.run.json", runOf("evil-eval-suite"));
    symlinkSync(join(outside, "evil.run.json"), join(dir, "link.run.json"));
    expect(() => reportFilesOf(contextOf(dir), join(dir, "*.json"))).toThrow(
      "inside the working directory",
    );
    expect(() => reportFilesOf(contextOf(dir), "../*.json")).toThrow(
      "inside the working directory",
    );
    expect(() => reportFilesOf(contextOf(dir), "runs/..\\x.json")).toThrow(
      "inside the working directory",
    );
    expect(() => reportFilesOf(contextOf(dir), "nope/*.json")).toThrow(
      "no run artifact matches nope/*.json",
    );
    expect(() => reportFilesOf(contextOf(dir), "*.run.json")).toThrow(
      "leaves the working directory",
    );
  });

  it("refuses a file that is not JSON, one that is not a run artifact and two runs of one suite", () => {
    const dir = projectDir();
    const bad = write(dir, "bad.json", "{");
    const other = write(dir, "other.json", { kind: "agboss.eval-baseline" });
    expect(() => artifactEvidenceOf(contextOf(dir), [bad])).toThrow(
      "bad.json is not a run artifact this agboss reads: not JSON",
    );
    expect(() => artifactEvidenceOf(contextOf(dir), [other])).toThrow(
      "other.json is not a run artifact",
    );
    const one = write(dir, "one.json", runOf("same-eval-suite"));
    const two = write(dir, "two.json", runOf("same-eval-suite"));
    expect(() => artifactEvidenceOf(contextOf(dir), [one, two])).toThrow(
      "one.json and two.json are both runs of same-eval-suite: name one",
    );
  });
});

describe("eval coverage: baselines", () => {
  const nodes = {
    "lookup-agent": {
      visits: 2,
      replayed: 0,
      usd: 0.02,
      tokens: 20,
      assertions: { trajectory: 2 },
    },
  };

  it("reads the full section, its cases' runs, cohorts and per-node figures, at the suite's own place", () => {
    const dir = projectDir();
    const full = sectionOf([
      caseOf("a-case", {
        cohorts: ["*", "region:eu"],
        nodes,
        branches: ["r>a"],
        passAtK: "unknown",
        skipped: 1,
      }),
    ]);
    const core = sectionOf([caseOf("only-core")]);
    write(dir, "eval-suites/baselines/desk-eval-suite.baseline.json", baselineOf({ core, full }));
    const found = baselineEvidenceOf(contextOf(dir), "desk-eval-suite");
    expect(found).toMatchObject({
      suite: "desk-eval-suite",
      source: "baseline",
      file: "eval-suites/baselines/desk-eval-suite.baseline.json",
      tier: EvalTier.Full,
    });
    expect(Object.keys(found?.cases ?? {})).toEqual(["a-case"]);
    expect(found?.cases["a-case"]).toEqual({
      planned: 2,
      executed: 2,
      skipped: 1,
      passed: 2,
      failed: 0,
      passAtK: "unknown",
      passHatK: true,
      cohorts: ["*", "region:eu"],
      nodes,
      branches: ["r>a"],
    });
  });

  it("falls back to the core section, and reads a baseline of before the figures with none", () => {
    const dir = projectDir();
    write(
      dir,
      "baselines/desk-eval-suite.baseline.json",
      baselineOf({ core: sectionOf([caseOf("c")]) }),
    );
    const found = baselineEvidenceOf(
      contextOf(dir, { "baseline-dir": "baselines" }),
      "desk-eval-suite",
    );
    expect(found?.tier).toBe(EvalTier.Core);
    expect(found?.cases.c).toMatchObject({ nodes: {}, branches: [] });
  });

  it("says nothing of a suite with no baseline, of a file that is a run artifact; refuses one that does not read", () => {
    const dir = projectDir();
    expect(baselineEvidenceOf(contextOf(dir), "none-eval-suite")).toBeUndefined();
    write(dir, "eval-suites/baselines/run-eval-suite.baseline.json", runOf("run-eval-suite"));
    expect(baselineEvidenceOf(contextOf(dir), "run-eval-suite")).toBeUndefined();
    write(dir, "eval-suites/baselines/bad-eval-suite.baseline.json", "{");
    expect(() => baselineEvidenceOf(contextOf(dir), "bad-eval-suite")).toThrow("not JSON");
    write(dir, "eval-suites/baselines/wrong-eval-suite.baseline.json", {
      kind: "agboss.eval-baseline",
      schemaVersion: 3,
    });
    expect(() => baselineEvidenceOf(contextOf(dir), "wrong-eval-suite")).toThrow(
      "invalid agboss.eval-baseline",
    );
  });

  it("without --reports the evidence is the baselines'; with them the artifacts', and the baselines are what they are compared with", () => {
    const dir = projectDir();
    const baseline = baselineOf({ full: sectionOf([caseOf("a-case")]) });
    write(dir, "eval-suites/baselines/a-eval-suite.baseline.json", {
      ...baseline,
      suite: "a-eval-suite",
    });
    write(dir, "eval-suites/baselines/c-eval-suite.baseline.json", {
      ...baseline,
      suite: "c-eval-suite",
    });
    write(dir, "runs/a.run.json", runOf("a-eval-suite"));
    const suites = ["a-eval-suite", "b-eval-suite", "c-eval-suite"];

    const plain = evidenceOf(contextOf(dir), suites);
    expect(plain.previous).toBeUndefined();
    expect(plain.evidence.map((one) => [one.suite, one.source])).toEqual([
      ["a-eval-suite", "baseline"],
      ["c-eval-suite", "baseline"],
    ]);

    const given = evidenceOf(contextOf(dir, { reports: "runs/*.run.json" }), suites);
    expect(given.evidence.map((one) => [one.suite, one.source])).toEqual([
      ["a-eval-suite", "run-artifact"],
      ["c-eval-suite", "baseline"],
    ]);
    expect(given.previous?.map((one) => [one.suite, one.source])).toEqual([
      ["a-eval-suite", "baseline"],
    ]);
  });
});

describe("a baseline keeps what its cases' nodes showed", () => {
  const found = {
    ...reportedCase("a-case", [
      {
        run: 1,
        threadId: "t",
        passed: true,
        checks: [{ check: "judge", kind: EvalCheckKind.Judge, status: CheckStatus.Passed }],
        executionUsd: usd(0.1234567),
        judgeUsd: usd(0),
        totalUsd: usd(0.1234567),
        executionTokens: 12.4,
        observed: { status: ExecutionStatus.Finished, route: ["lookup-agent"], tools: [] },
      },
    ]),
  };

  it("one visit per run of the target of a suite of one node, to digits a diff holds; nothing for a workflow run with no trace", () => {
    const node = compactCaseOf(found, "triage-router");
    expect(node.nodes).toEqual({
      "triage-router": {
        visits: 1,
        replayed: 0,
        usd: 0.123457,
        tokens: 12,
        assertions: { judge: 1 },
      },
    });
    expect(node.branches).toEqual(["triage-router>lookup-agent"]);
    const flow = compactCaseOf(found);
    expect(flow.nodes).toBeUndefined();
    expect(flow.branches).toBeUndefined();
    expect(Object.keys(flow)).not.toContain("nodes");
  });

  it("is read back by the baseline's schema, and a figure that is not one fails closed", () => {
    const node = compactCaseOf(found, "triage-router");
    const baseline = baselineOf({ full: sectionOf([{ ...caseOf("a-case"), ...node }]) });
    expect(compactBaselineSchema.safeParse(JSON.parse(JSON.stringify(baseline))).success).toBe(
      true,
    );
    const broken = JSON.parse(JSON.stringify(baseline)) as {
      sections: { full: { cases: { nodes: Record<string, { visits: unknown }> }[] } };
    };
    const [first] = broken.sections.full.cases;
    if (first?.nodes["triage-router"] !== undefined) first.nodes["triage-router"].visits = "many";
    expect(compactBaselineSchema.safeParse(broken).success).toBe(false);
  });
});
