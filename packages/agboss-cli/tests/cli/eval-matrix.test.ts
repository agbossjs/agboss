/**
 * #1476: `agboss eval matrix --profiles <base,cand…>` — the same suites under a base profile and candidates in one run, one
 * `SpendMeter` for all of them, each candidate against the base: pass@k / pass^k, cost, tokens, latency, cohorts. The
 * fixture's provider answers by the model a profile names (`cli/desk` base, `cli/cheap`, `cli/weak`): no model API, $0.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope } from "./agboss.js";
import { ProfileStatus } from "../../src/eval/matrix-budget.js";
import type { EvalMatrixResult } from "../../src/eval/matrix-cli.js";
import { CALL_MS } from "../fixtures/cli/eval-matrix/eval-matrix.application.js";

const APPLICATION = new URL(
  "../fixtures/cli/eval-matrix/eval-matrix.application.ts",
  import.meta.url,
).pathname;
const MATRIX = ["eval", "matrix", "--application", APPLICATION] as const;
const THREE = [...MATRIX, "--profiles", "base,cheap,weak"] as const;
const project = (): string => mkdtempSync(join(tmpdir(), "agboss-eval-matrix-"));
const resultOf = (call: { stdout: string; stderr: string; code: number }): EvalMatrixResult =>
  envelope(call).result as EvalMatrixResult;

/** What one `base` run costs: two model calls of 1000 + 100 tokens at $1 per million. */
const BASE_RUN_USD = 0.0022;
const BASE_RUN_TOKENS = 2200;

describe("#1476: eval matrix compares 3 profiles across suites with cache isolation & slices", () => {
  it("runs every suite under the three profiles and compares each candidate with the base", async () => {
    const call = await agboss([...THREE, "--all", "--json"], project());

    expect(call.code).toBe(0);
    const result = resultOf(call);
    expect(result).toMatchObject({ kind: "agboss.eval-matrix", schemaVersion: 1, base: "base" });
    expect(result.suites).toEqual(["second-eval-suite", "steady-eval-suite"]);
    const [base, cheap, weak] = result.profiles;
    expect([base?.profile, cheap?.profile, weak?.profile]).toEqual(["base", "cheap", "weak"]);
    // base: 3 cases (steady 2, second 1), each one run of two model calls
    expect(base).toMatchObject({
      status: "complete",
      cases: 3,
      passAtK: 3,
      passHatK: 3,
      pareto: "base",
    });
    expect(base?.spentUsd).toBeCloseTo(3 * BASE_RUN_USD, 8);
    expect(base?.tokens).toBe(3 * BASE_RUN_TOKENS);
    // cheap: the same quality for a tenth of the price, and faster
    expect(cheap).toMatchObject({ status: "complete", passHatK: 3, pareto: "dominates" });
    expect(cheap?.spentUsd).toBeCloseTo((3 * BASE_RUN_USD) / 10, 8);
    // weak never uses the tool: nothing passes, and it is cheaper: a trade-off
    expect(weak).toMatchObject({ status: "complete", passAtK: 0, passHatK: 0, pareto: "tradeoff" });
    expect(weak?.latencyP50Ms).not.toBeNull();
  });

  it("a profile's latency is the fixture's: what its model calls last on the virtual clock, whatever the runner's load", async () => {
    const result = resultOf(await agboss([...THREE, "--all", "--json"], project()));

    const [base, cheap, weak] = result.profiles;
    // a step of base and of cheap makes two model calls, one of weak's makes one
    expect(base?.latencyP50Ms).toBe(2 * (CALL_MS["cli/desk"] ?? NaN));
    expect(cheap?.latencyP50Ms).toBe(2 * (CALL_MS["cli/cheap"] ?? NaN));
    expect(weak?.latencyP50Ms).toBe(CALL_MS["cli/weak"]);
  });

  it("each candidate's suites are compared case by case and its cohorts as one pass rate", async () => {
    const result = resultOf(await agboss([...THREE, "--all", "--json"], project()));

    const weakSteady = result.comparisons.find(
      (one) => one.profile === "weak" && one.suite === "steady-eval-suite",
    );
    expect(weakSteady?.comparison.regressed).toEqual(["looks-order-7-up", "asks-about-order-7"]);
    const cheapSuites = result.comparisons.filter((one) => one.profile === "cheap");
    expect(cheapSuites.map((one) => [one.suite, one.comparison.regressed])).toEqual([
      ["second-eval-suite", []],
      ["steady-eval-suite", []],
    ]);
    const cohort = (profile: string, name: string) =>
      result.slices.find((one) => one.profile === profile && one.cohort === name);
    expect(cohort("weak", "intent:lookup")).toMatchObject({
      cases: 2,
      baseRate: 1,
      candidateRate: 0,
      isRegressed: true,
    });
    expect(cohort("weak", "*")).toMatchObject({ cases: 3, baseRate: 1, candidateRate: 0 });
    expect(cohort("cheap", "intent:lookup")).toMatchObject({
      candidateRate: 1,
      isRegressed: false,
    });
  });

  it("prints the side-by-side table and the cohorts, and exits 0 although a candidate regressed", async () => {
    const call = await agboss([...THREE, "--all"], project());

    expect(call.code).toBe(0);
    expect(call.stderr + call.stdout).toMatch(
      /profile\s+status\s+pass@k\s+pass\^k\s+USD\s+tokens\s+p50\s+p95\s+pareto/,
    );
    expect(call.stderr + call.stdout).toContain("base (base)");
    expect(call.stderr + call.stdout).toContain(
      "slice intent:lookup · weak: pass rate 1.00 → 0.00 over 2 cases (regressed)",
    );
    expect(call.stderr + call.stdout).toContain(
      "regressed · weak · steady-eval-suite: looks-order-7-up, asks-about-order-7",
    );
  });

  it("with k = 3 every profile runs every case three times, none reusing the run before it", async () => {
    const cwd = project();
    const call = await agboss(
      [
        ...THREE,
        "--suite",
        "steady-eval-suite",
        "--runs",
        "3",
        "--mode",
        "stability",
        "--replay-unchanged",
        "--report",
        "matrix.json",
        "--json",
      ],
      cwd,
    );

    expect(call.code).toBe(0);
    const file = JSON.parse(readFileSync(join(cwd, "matrix.json"), "utf8")) as {
      runs: {
        profile: string;
        report: { cases: { passed: number; runResults: { run: number }[] }[] };
      }[];
    };
    expect(file.runs.map((one) => one.profile)).toEqual(["base", "cheap", "weak"]);
    for (const one of file.runs)
      for (const found of one.report.cases)
        expect(found.runResults.map((result) => result.run)).toEqual([1, 2, 3]);
    // a profile's runs are its own: the weak model never inherits what the base measured
    const passed = file.runs.map((one) => one.report.cases.map((found) => found.passed));
    expect(passed).toEqual([
      [3, 3],
      [3, 3],
      [0, 0],
    ]);
  });

  it("--report writes the matrix and every run's artifact; --suite and --workflow choose the suites", async () => {
    const cwd = project();
    const one = await agboss(
      [
        ...MATRIX,
        "--profiles",
        "base,cheap",
        "--suite",
        "steady-eval-suite",
        "--report",
        "out/matrix.json",
      ],
      cwd,
    );
    const workflow = await agboss(
      [...MATRIX, "--profiles", "base,cheap", "--workflow", "lookup-workflow", "--json"],
      cwd,
    );

    expect(one.code).toBe(0);
    const file = JSON.parse(readFileSync(join(cwd, "out/matrix.json"), "utf8")) as {
      kind: string;
      suites: string[];
      runs: { report: { kind: string } }[];
    };
    expect(file).toMatchObject({ kind: "agboss.eval-matrix", suites: ["steady-eval-suite"] });
    expect(file.runs.map((run) => run.report.kind)).toEqual(["agboss.eval-run", "agboss.eval-run"]);
    expect(resultOf(workflow).suites).toEqual(["second-eval-suite", "steady-eval-suite"]);
  });
});

describe("#1476: eval matrix halts on the shared SpendMeter cap (exit 8)", () => {
  it("one cap for every profile: the profile it reaches is cut short, the ones after it never start, none is compared", async () => {
    // base: 3 runs = $0.0066 (under the cap); cheap: $0.00022 a run reaches $0.007 on its second run
    const call = await agboss([...THREE, "--all", "--max-spend", "0.007", "--json"], project());

    expect(call.code).toBe(8);
    expect(envelope(call)).toMatchObject({ error: { code: "eval.budget-exceeded" } });
    const result = resultOf(call);
    expect(result.profiles.map((one) => [one.profile, one.status])).toEqual([
      ["base", "complete"],
      ["cheap", "cut-short"],
      ["weak", "skipped"],
    ]);
    expect(result.profiles.map((one) => one.pareto)).toEqual(["base", "incomplete", "incomplete"]);
    expect(result.comparisons).toEqual([]);
    expect(result.budget).toMatchObject({ maxSpendUsd: 0.007, exceeded: "spend" });
    const spent = result.profiles.reduce((sum, one) => sum + one.spentUsd, 0);
    expect(result.budget?.spentUsd).toBeCloseTo(spent, 8);
    expect(spent).toBeLessThan(0.0075);
    const message = (envelope(call) as { error: { message: string } }).error.message;
    expect(message).toContain("--max-spend $0.007");
    expect(message).toContain("base complete, cheap cut-short, weak skipped");
  });

  it("--max-tokens is the same one cap, in tokens", async () => {
    const call = await agboss([...THREE, "--all", "--max-tokens", "7000", "--json"], project());

    expect(call.code).toBe(8);
    expect(resultOf(call).profiles.map((one) => one.status)).toEqual([
      "complete",
      "cut-short",
      "skipped",
    ]);
    expect(resultOf(call).budget).toMatchObject({ maxTokens: 7000, exceeded: "tokens" });
    expect((envelope(call) as { error: { message: string } }).error.message).toContain(
      "--max-tokens 7000",
    );
  });

  it("a cap that is never reached cuts nothing: exit 0, and the meter counted every profile", async () => {
    const call = await agboss([...THREE, "--all", "--max-spend", "2.00", "--json"], project());

    expect(call.code).toBe(0);
    const result = resultOf(call);
    const spent = result.profiles.reduce((sum, one) => sum + one.spentUsd, 0);
    expect(result.budget?.spentUsd).toBeCloseTo(spent, 8);
    expect(result.budget?.exceeded).toBeUndefined();
    expect(result.profiles.map((one) => one.status)).toEqual([
      ProfileStatus.Complete,
      ProfileStatus.Complete,
      ProfileStatus.Complete,
    ]);
  });

  it("a cap of 0 starts nothing at all: every profile is skipped, exit 8", async () => {
    const call = await agboss([...THREE, "--all", "--max-spend", "0", "--json"], project());

    expect(call.code).toBe(8);
    expect(resultOf(call).profiles.map((one) => one.status)).toEqual([
      "skipped",
      "skipped",
      "skipped",
    ]);
  });
});

describe("#1476: eval matrix usage errors cost nothing", () => {
  it("fewer than two profiles, none, a name twice or an empty name: exit 2", async () => {
    const cwd = project();
    for (const argv of [
      [...MATRIX, "--profiles", "base"],
      [...MATRIX],
      [...MATRIX, "--profiles", "base,base"],
      [...MATRIX, "--profiles", "base,,cheap"],
    ]) {
      const call = await agboss([...argv, "--all"], cwd);
      expect([argv.slice(4).join(" "), call.code]).toEqual([argv.slice(4).join(" "), 2]);
    }
    const one = await agboss([...MATRIX, "--profiles", "base", "--all"], cwd);
    expect(one.stderr).toContain("option --profiles needs at least 2 profiles");
    const none = await agboss([...MATRIX, "--all"], cwd);
    expect(none.stderr).toContain("--profiles");
  });

  it("an unknown profile: exit 2, naming the profile and the ones there are, before any model is called", async () => {
    const call = await agboss(
      [...MATRIX, "--profiles", "base,ghost", "--all", "--json"],
      project(),
    );

    expect(call.code).toBe(2);
    expect((envelope(call) as { error: { message: string } }).error.message).toMatch(
      /names "ghost": no profile "ghost".*available: .*cheap/,
    );
  });

  it("--suite, --workflow, --all and --affected choose alone; an unknown suite or workflow is exit 2", async () => {
    const cwd = project();
    const both = await agboss([...THREE, "--suite", "steady-eval-suite", "--all"], cwd);
    const suite = await agboss([...THREE, "--suite", "nope"], cwd);
    const workflow = await agboss([...THREE, "--workflow", "nope"], cwd);
    const several = await agboss([...THREE], cwd);

    for (const call of [both, suite, workflow, several]) expect(call.code).toBe(2);
    expect(both.stderr).toContain("cannot be given together");
    expect(workflow.stderr).toContain('no eval suite runs the workflow "nope"');
    expect(several.stderr).toContain("2 eval suites: name one with --suite");
  });

  it("never writes a baseline or a profile file, and writes no report unasked", async () => {
    const cwd = project();
    await agboss([...THREE, "--all"], cwd);

    expect(existsSync(join(cwd, "eval-suites"))).toBe(false);
    expect(existsSync(join(cwd, "matrix.json"))).toBe(false);
    const save = await agboss([...THREE, "--all", "--save-baseline"], cwd);
    expect(save.code).toBe(2);
    expect(save.stderr).toContain("unknown option --save-baseline");
  });

  it("is documented as a command: help lists it, with its exit codes", async () => {
    const help = await agboss(["help", "eval", "matrix", "--json"], project());

    expect(help.code).toBe(0);
    const described = envelope(help).result as {
      cost: string;
      mutates: string;
      exitCodes: { code: number }[];
      category: string;
    };
    expect(described).toMatchObject({
      cost: "llm",
      mutates: "writes-external",
      category: "Run & Compare",
    });
    expect(described.exitCodes.map((one) => one.code)).toEqual([0, 2, 3, 8]);
  });
});
