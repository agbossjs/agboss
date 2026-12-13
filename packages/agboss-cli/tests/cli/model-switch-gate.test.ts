/**
 * #726 AC1: `agboss gate run model-switch --base-profile <A> --candidate-profile <B> [--shadow-report <file>]` — the
 * candidate's shadow replay checked at $0, then the suites under both profiles through `eval matrix`'s machinery, the
 * candidate against the base. The fixture's provider answers by the model a profile names (base: the desk model, cheap:
 * the same answers for a tenth of the price, weak: never uses the tool): no model API, $0.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agboss, envelope, type AgbossCall } from "./agboss.js";

const APPLICATION = new URL(
  "../fixtures/cli/eval-matrix/eval-matrix.application.ts",
  import.meta.url,
).pathname;

/** A project root holding the policy given. */
function project(policy: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "agboss-model-switch-"));
  writeFileSync(join(cwd, "gates.yaml"), policy);
  return cwd;
}

const SWITCH = (lines: string): string => `gates:\n  model-switch:\n${lines}`;
const EVAL = "    eval: { mode: fast-gate, maxTokens: 1000000, maxCostIncreasePct: 20 }\n";

const run = (
  cwd: string,
  base: string,
  candidate: string,
  ...more: string[]
): Promise<AgbossCall> =>
  agboss(
    [
      "gate",
      "run",
      "model-switch",
      "--base-profile",
      base,
      "--candidate-profile",
      candidate,
      "--application",
      APPLICATION,
      "--json",
      ...more,
    ],
    cwd,
  );

interface Result {
  readonly stages: readonly { stage: string; status: string; exitCode: number }[];
  readonly failedStage?: string;
  readonly modelSwitch?: {
    base: string;
    candidate: string;
    shadow?: { replayed: number; breaches: string[] };
    matrix?: { base: string; comparisons: { profile: string; suite: string }[] };
  };
}
const resultOf = (call: AgbossCall): Result => envelope(call).result as Result;
const errorOf = (call: AgbossCall) =>
  envelope(call).error as { code: string; exitCode: number; message: string };

/** An `agboss.shadow-replay` report as `eval shadow-replay --report` writes one (the fields the gate reads). */
function shadowReport(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    kind: "agboss.shadow-replay",
    schemaVersion: 1,
    profile: "cheap",
    selected: 100,
    replayed: 100,
    notReplayed: 0,
    divergence: {
      matched: 97,
      "route-changed": 2,
      "diverged-boundary": 1,
      "new-pause": 0,
      "missing-pause": 0,
      "new-error": 0,
      "resolved-error": 0,
    },
    judges: [
      {
        judge: "grounded-judge",
        judged: 90,
        keptPassed: 81,
        candidatePassed: 80,
        keptPassRate: 0.9,
        candidatePassRate: 0.8889,
        delta: -0.0111,
        noVerdict: 0,
      },
    ],
    ...over,
  });
}

const SHADOW =
  "    shadow: { maxNewErrorRate: 0.02, maxDivergedBoundaryRate: 0.05, maxJudgePassRateDrop: 0.05 }\n";

function withReport(cwd: string, body: string): string {
  writeFileSync(join(cwd, "shadow.json"), body);
  return "shadow.json";
}

describe("#726 AC1: gate run model-switch", () => {
  it("exits 0 when the candidate holds every threshold: the same quality for less", async () => {
    const call = await run(project(SWITCH(EVAL)), "base", "cheap");

    expect(call.code, call.stderr).toBe(0);
    const result = resultOf(call);
    expect(result.stages.map((one) => [one.stage, one.status])).toEqual([
      ["language", "passed"],
      ["gate", "passed"],
      ["eval", "passed"],
    ]);
    expect(result.modelSwitch).toMatchObject({ base: "base", candidate: "cheap" });
    expect(result.modelSwitch?.matrix?.base).toBe("base");
    expect(result.modelSwitch?.matrix?.comparisons.map((one) => one.suite)).toEqual([
      "second-eval-suite",
      "steady-eval-suite",
    ]);
    expect(call.stderr).toContain("running the model switch: base → cheap (fast-gate)");
    expect(call.stderr).toContain(
      "slice intent:lookup · cheap: pass rate 1.00 → 1.00 over 2 cases",
    );
    expect(envelope(call).warnings).toContain(
      "base: [application.in-memory-cost-ledger] in-memory cost ledger: each application instance counts budgets on its own and the counters reset on restart",
    );
  });

  it("exits 5 on a candidate that regressed: the cases and the cohort it lost are named", async () => {
    const call = await run(project(SWITCH(EVAL)), "base", "weak");

    expect(call.code).toBe(5);
    expect(resultOf(call).failedStage).toBe("eval");
    const error = errorOf(call);
    expect(error.code).toBe("eval.model-switch-regressed");
    expect(error.message).toContain(
      "steady-eval-suite: 2 case(s) regressed — looks-order-7-up, asks-about-order-7",
    );
    expect(error.message).toContain("cohort intent:lookup: pass rate 1.0000 → 0.0000");
  });

  it("exits 5 on a candidate whose executions cost more than maxCostIncreasePct over the base's", async () => {
    const call = await run(project(SWITCH(EVAL)), "cheap", "base");

    expect(call.code).toBe(5);
    expect(errorOf(call).message).toMatch(
      /the candidate's executions cost \$0\.\d{4} against \$0\.\d{4} \(\+900\.0%\) > maxCostIncreasePct 20/u,
    );
  });

  it("a suite's own Pareto cost budget stops a dearer candidate; without one and without maxCostIncreasePct it passes", async () => {
    const pareto = await run(
      project(SWITCH("    eval: { maxTokens: 1000000 }\n")),
      "cheap",
      "base",
    );
    expect(pareto.code).toBe(5);
    expect(errorOf(pareto).message).toBe(
      "steady-eval-suite: the cost budget moved past its pareto limit",
    );

    const call = await run(
      project(SWITCH("    eval: { maxTokens: 1000000, suites: [second-eval-suite] }\n")),
      "cheap",
      "base",
    );
    expect(call.code, JSON.stringify(envelope(call).error)).toBe(0);
  });

  it("a cap that keeps a profile from finishing is exit 8: a profile that did not finish is never compared", async () => {
    const call = await run(project(SWITCH("    eval: { maxTokens: 3000 }\n")), "base", "cheap");

    expect(call.code).toBe(8);
    expect(errorOf(call).code).toBe("eval.budget-exceeded");
  });

  it("runs only the suites the policy names, and refuses a name that is no suite", async () => {
    const named = await run(
      project(SWITCH("    eval: { maxTokens: 1000000, suites: [steady-eval-suite] }\n")),
      "base",
      "cheap",
    );
    expect(named.code, named.stderr).toBe(0);
    expect(resultOf(named).modelSwitch?.matrix?.comparisons.map((one) => one.suite)).toEqual([
      "steady-eval-suite",
    ]);

    const unknown = await run(
      project(SWITCH("    eval: { maxTokens: 1000000, suites: [gone-eval-suite] }\n")),
      "base",
      "cheap",
    );
    expect(unknown.code).toBe(7);
    expect(errorOf(unknown)).toMatchObject({ code: "gates.invalid" });
    expect(errorOf(unknown).message).toContain("gone-eval-suite");
  });

  it("an application with no eval suite of a workflow is no switch to compare: gates.invalid", async () => {
    const empty = new URL(
      "../fixtures/cli/gate-eval-empty/gate-eval-empty.application.ts",
      import.meta.url,
    ).pathname;

    const call = await agboss(
      [
        "gate",
        "run",
        "model-switch",
        "--base-profile",
        "base",
        "--candidate-profile",
        "cheap",
        "--application",
        empty,
        "--json",
      ],
      project(SWITCH(EVAL)),
    );

    expect(call.code).toBe(7);
    expect(errorOf(call)).toMatchObject({ code: "gates.invalid" });
    expect(errorOf(call).message).toContain("selects no eval suite of a workflow");
  });

  it("suites: affected is refused: a switch of model touches every suite its models run, which no diff shows", async () => {
    const call = await run(
      project(SWITCH("    eval: { maxTokens: 1000000, suites: affected }\n")),
      "base",
      "cheap",
    );

    expect(call.code, JSON.stringify(envelope(call).error)).toBe(7);
    expect(errorOf(call)).toMatchObject({ code: "gates.invalid" });
    expect(errorOf(call).message).toContain(
      "gates.model-switch.eval.suites: affected — a model switch touches every suite",
    );
  });

  it("a spend limit of the policy is the matrix's cap: past it, exit 8", async () => {
    const call = await run(
      project(SWITCH("    eval: { maxSpend: 0.001 USD, maxTokens: 1000000 }\n")),
      "base",
      "cheap",
    );

    expect(call.code).toBe(8);
    expect(errorOf(call).message).toContain("--max-spend $0.001");
  });

  it("a matrix-only gate says no shadow verdict, and its pass reads as one", async () => {
    const result = resultOf(await run(project(SWITCH(EVAL)), "base", "cheap"));

    expect(Object.keys(result.modelSwitch ?? {})).toEqual(["base", "candidate", "matrix"]);
    expect(result.stages.at(-1)).toEqual({ stage: "eval", status: "passed", exitCode: 0 });
  });

  describe("under a period limit", () => {
    const LIMITED =
      "spendStore: { kind: local-disk }\neval: { maxSpendPerPeriod: { maxSpend: 10 USD, window: calendar-month } }\n";
    const records = (cwd: string): { phase: string; spentUsd: number; spentTokens: number }[] => {
      const folder = join(cwd, ".agboss/eval-spend", new Date().toISOString().slice(0, 7));
      return readdirSync(folder)
        .sort()
        .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as never);
    };

    it("the matrix's spend settles the run's reservation", async () => {
      const cwd = project(
        LIMITED + SWITCH("    eval: { mode: fast-gate, maxSpend: 1 USD, maxTokens: 1000000 }\n"),
      );

      const call = await run(cwd, "base", "cheap");

      expect(call.code, call.stderr).toBe(0);
      const settled = records(cwd).find((one) => one.phase === "settled");
      // base: 3 cases × $0.0022 (2200 tokens); cheap: a tenth of the price, the same tokens
      expect(settled?.spentUsd).toBeCloseTo(3 * 0.0022 * 1.1, 8);
      expect(settled?.spentTokens).toBe(2 * 3 * 2200);
    });

    it("a shadow breach settles at $0: no model was called", async () => {
      const cwd = project(LIMITED + SWITCH(SHADOW + EVAL));
      const body = shadowReport({
        divergence: { "new-error": 50, "diverged-boundary": 0, "route-changed": 0 },
      });

      const call = await run(cwd, "base", "cheap", "--shadow-report", withReport(cwd, body));

      expect(call.code).toBe(5);
      expect(records(cwd).find((one) => one.phase === "settled")).toMatchObject({
        spentUsd: 0,
        spentTokens: 0,
      });
    });

    it("a shadow-only gate calls no model and reads no ledger", async () => {
      const cwd = project(LIMITED + SWITCH(SHADOW));

      const call = await run(
        cwd,
        "base",
        "cheap",
        "--shadow-report",
        withReport(cwd, shadowReport()),
      );

      expect(call.code, call.stderr).toBe(0);
      expect(existsSync(join(cwd, ".agboss/eval-spend"))).toBe(false);
      expect(envelope(call).warnings).toEqual([]);
    });
  });

  describe("the profiles are read before anything runs", () => {
    it.each([
      [["--base-profile", "base"], "usage.missing-option"],
      [["--candidate-profile", "cheap"], "usage.missing-option"],
      [["--base-profile", "base", "--candidate-profile", "base"], "usage.option-value"],
    ])("model-switch with %j is exit 2 (%s)", async (flags, code) => {
      const call = await agboss(
        ["gate", "run", "model-switch", "--application", APPLICATION, "--json", ...flags],
        project(SWITCH(EVAL)),
      );

      expect(call.code).toBe(2);
      expect(errorOf(call).code).toBe(code);
      expect(call.stderr).not.toContain("running the model switch");
    });

    it("another trigger refuses the model-switch options", async () => {
      const call = await agboss(
        [
          "gate",
          "run",
          "pull-request",
          "--candidate-profile",
          "cheap",
          "--application",
          APPLICATION,
          "--json",
        ],
        project("gates:\n  pull-request: {}\n"),
      );

      expect(call.code).toBe(2);
      expect(errorOf(call)).toMatchObject({ code: "usage.option-value" });
      expect(errorOf(call).message).toContain(
        "--candidate-profile belongs to the model-switch gate",
      );
    });
  });

  describe("the shadow verdict, before any model call", () => {
    it("a gate that declares shadow and is given no report fails closed: exit 7", async () => {
      const call = await run(project(SWITCH(SHADOW + EVAL)), "base", "cheap");

      expect(call.code).toBe(7);
      expect(errorOf(call).code).toBe("gate.shadow-report-missing");
      expect(resultOf(call).modelSwitch).toBeUndefined();
      expect(call.stderr).not.toContain("running the model switch");
    });

    it.each([
      ["not JSON", "{", "is not JSON"],
      [
        "another kind",
        JSON.stringify({ kind: "agboss.eval-matrix" }),
        "is not an agboss.shadow-replay report of version 1",
      ],
      [
        "another profile",
        shadowReport({ profile: "weak" }),
        "replayed the profile weak, not the candidate cheap",
      ],
      ["the application as written", shadowReport({ profile: null }), "the application as written"],
      ["cut short by its cap", shadowReport({ notReplayed: 3 }), "is cut short: its cap kept 3"],
      [
        "no replay",
        shadowReport({
          replayed: 0,
          divergence: { "new-error": 0, "diverged-boundary": 0, "route-changed": 0 },
        }),
        "replayed 0 executions, fewer than the 1",
      ],
      ["no judge measured", shadowReport({ judges: [] }), "measured no judge on both sides"],
      [
        "run without --judges",
        shadowReport({ judges: undefined }),
        "measured no judge on both sides",
      ],
    ])("a report %s is no evidence: exit 7", async (_name, body, said) => {
      const cwd = project(SWITCH(SHADOW + EVAL));

      const call = await run(cwd, "base", "cheap", "--shadow-report", withReport(cwd, body));

      expect(call.code).toBe(7);
      expect(errorOf(call).code).toBe("gate.shadow-report-invalid");
      expect(errorOf(call).message).toContain(said);
      expect(call.stderr).not.toContain("running the model switch");
    });

    it("a report that is not there is no evidence", async () => {
      const call = await run(
        project(SWITCH(SHADOW)),
        "base",
        "cheap",
        "--shadow-report",
        "gone.json",
      );

      expect(call.code).toBe(7);
      expect(errorOf(call).message).toContain("gone.json is not there");
    });

    it("fewer replays than minReplayed are no evidence", async () => {
      const cwd = project(SWITCH("    shadow: { maxNewErrorRate: 0.02, minReplayed: 500 }\n"));

      const call = await run(
        cwd,
        "base",
        "cheap",
        "--shadow-report",
        withReport(cwd, shadowReport()),
      );

      expect(call.code).toBe(7);
      expect(errorOf(call).message).toContain("replayed 100 executions, fewer than the 500");
    });

    it("a report committed to the repository is no evidence: the gate reads what its own pipeline made", async () => {
      const cwd = project(SWITCH(SHADOW));
      const file = withReport(cwd, shadowReport());
      execFileSync("git", ["init", "-q"], { cwd });
      execFileSync("git", ["add", file], { cwd });

      const call = await run(cwd, "base", "cheap", "--shadow-report", file);

      expect(call.code).toBe(7);
      expect(errorOf(call).message).toContain("is committed to the repository");
    });

    it("a breach is exit 5 at $0: the matrix never runs", async () => {
      const cwd = project(SWITCH(SHADOW + EVAL));
      const body = shadowReport({
        divergence: { matched: 90, "route-changed": 0, "diverged-boundary": 6, "new-error": 4 },
        judges: [
          { judge: "grounded-judge", judged: 50, keptPassRate: 0.9, candidatePassRate: 0.7 },
          { judge: "polite-judge", judged: 0, keptPassRate: null, candidatePassRate: null },
          { judge: "tone-judge", judged: 50, keptPassRate: 0.8, candidatePassRate: 0.76 },
        ],
      });

      const call = await run(cwd, "base", "cheap", "--shadow-report", withReport(cwd, body));

      expect(call.code).toBe(5);
      const error = errorOf(call);
      expect(error.code).toBe("eval.model-switch-regressed");
      expect(error.message).toBe(
        "shadow new-error rate 0.0400 > maxNewErrorRate 0.02; shadow diverged-boundary rate 0.0600 > maxDivergedBoundaryRate 0.05; shadow judge grounded-judge pass rate 0.9000 → 0.7000 (−0.2000) > maxJudgePassRateDrop 0.05",
      );
      expect(resultOf(call).modelSwitch?.shadow?.replayed).toBe(100);
      expect(resultOf(call).modelSwitch?.matrix).toBeUndefined();
      expect(call.stderr).not.toContain("running the model switch");
    });

    it("a route-changed limit reads its own share", async () => {
      const cwd = project(SWITCH("    shadow: { maxRouteChangedRate: 0.01 }\n"));

      const call = await run(
        cwd,
        "base",
        "cheap",
        "--shadow-report",
        withReport(cwd, shadowReport()),
      );

      expect(call.code).toBe(5);
      expect(errorOf(call).message).toBe(
        "shadow route-changed rate 0.0200 > maxRouteChangedRate 0.01",
      );
    });

    it("a share exactly at its limit holds", async () => {
      const cwd = project(
        SWITCH("    shadow: { maxRouteChangedRate: 0.02, maxDivergedBoundaryRate: 0.01 }\n"),
      );

      const call = await run(
        cwd,
        "base",
        "cheap",
        "--shadow-report",
        withReport(cwd, shadowReport()),
      );

      expect(call.code, call.stderr).toBe(0);
    });

    it("a gate of only a shadow verdict passes on a clean report and runs no suite", async () => {
      // (its eval stage reads as passed, with nothing to warn of)
      const cwd = project(SWITCH(SHADOW));

      const call = await run(
        cwd,
        "base",
        "cheap",
        "--shadow-report",
        withReport(cwd, shadowReport()),
      );

      expect(call.code, call.stderr).toBe(0);
      expect(resultOf(call).stages.map((one) => one.stage)).toEqual(["language", "gate", "eval"]);
      expect(resultOf(call).modelSwitch).toEqual({
        base: "base",
        candidate: "cheap",
        shadow: { replayed: 100, breaches: [] },
      });
    });

    it("a clean report, then the matrix: both verdicts in result.modelSwitch", async () => {
      const cwd = project(SWITCH(SHADOW + EVAL));

      const call = await run(
        cwd,
        "base",
        "cheap",
        "--shadow-report",
        withReport(cwd, shadowReport()),
      );

      expect(call.code, call.stderr).toBe(0);
      expect(resultOf(call).modelSwitch?.shadow).toEqual({ replayed: 100, breaches: [] });
      expect(resultOf(call).modelSwitch?.matrix?.base).toBe("base");
    });
  });

  describe("gates.yaml", () => {
    it.each([
      [
        "neither eval nor shadow",
        "    tests: required\n",
        "a model-switch gate names eval, shadow or both",
      ],
      [
        "a shadow with no limit",
        "    shadow: { minReplayed: 5 }\n",
        "a shadow verdict names at least one limit",
      ],
      [
        "the holdout",
        "    eval: { maxTokens: 1000, holdout: true }\n",
        "the holdout runs only on the release and schedule gates",
      ],
      [
        "the holdout's age",
        "    eval: { maxTokens: 1000, holdoutMaxAge: 7d }\n",
        "checked only on the protected gate",
      ],
      [
        "a share above 1",
        "    shadow: { maxNewErrorRate: 2 }\n",
        "model-switch.shadow.maxNewErrorRate",
      ],
    ])("%s is gates.invalid", async (_name, lines, said) => {
      const call = await run(project(SWITCH(lines)), "base", "cheap");

      expect(call.code).toBe(7);
      expect(errorOf(call).code).toBe("gates.invalid");
      expect(errorOf(call).message).toContain(said);
    });

    it("the replay cache is refused on a model switch: a cached step of the base's model would stand for the candidate's", async () => {
      const call = await run(
        project(SWITCH("    eval: { maxTokens: 1000000, replayCache: true }\n")),
        "base",
        "cheap",
      );

      expect(call.code).toBe(7);
      expect(errorOf(call).message).toContain("a model switch and a holdout run replay nothing");
    });

    it("an undeclared model-switch gate is not run", async () => {
      const call = await run(project("gates:\n  pull-request: {}\n"), "base", "cheap");

      expect(call.code).toBe(2);
      expect(errorOf(call).code).toBe("gate.trigger-not-declared");
    });
  });
});
