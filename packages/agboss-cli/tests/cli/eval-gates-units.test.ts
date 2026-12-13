/**
 * #726: the eval gates' parts on their own — the lines `gates.yaml` gains, the model-switch verdicts, the period limit's
 * check, caps and guard, the spend of a stage, the notices. The end-to-end cases are model-switch-gate.test.ts,
 * period-spend-ledger.test.ts and gate-notify.test.ts; these pin every boundary and every word.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EvalRunReport } from "@agboss/core/eval";
import { asFixture } from "../../../agboss/tests/helpers/as-fixture.js";
import {
  hasPeriodLimit,
  PERIOD_BUDGET_CHECK,
  periodBudgetProblems,
} from "../../src/cli/check-period-budget.js";
import type { CommandContext } from "../../src/cli/context.js";
import { CliError } from "../../src/cli/errors.js";
import type { GateDataTarget } from "../../src/cli/gate-check.js";
import { asksGatedEval, gatedEvalStage } from "../../src/cli/gate-eval-gated.js";
import { NO_HOLDOUT } from "../../src/cli/gate-eval-holdout.js";
import { shadowOf, switchProfilesOf } from "../../src/cli/gate-model-switch-input.js";
import { modelSwitchStage, switchSuitesOf } from "../../src/cli/gate-model-switch.js";
import { loadCliApplication } from "../../src/cli/cli-application.js";
import { evalPlanOf } from "../../src/cli/gate-eval-plan.js";
import { toGitHub } from "../../src/cli/gate-notify-github.js";
import { noticeOf, noticeText } from "../../src/cli/gate-notify-text.js";
import { notified } from "../../src/cli/gate-notify.js";
import { periodBudgeted } from "../../src/cli/gate-period-budget.js";
import { clampedPolicy, periodCapsOf } from "../../src/cli/gate-period-caps.js";
import { spentOfReports } from "../../src/cli/gate-stage-spend.js";
import type { GatesPolicy } from "../../src/cli/gates-policy.js";
import {
  notifyLines,
  periodLines,
  shadowLines,
  spendStoreLines,
} from "../../src/cli/gates-policy-lines.js";
import {
  costIncreasePctOf,
  executionUsdOf,
  matrixBreachesOf,
  modelSwitchRegressed,
  shadowBreachesOf,
  shadowReportOfText,
  type GateShadowReport,
} from "../../src/eval/model-switch-gate.js";
import type { MatrixReport } from "../../src/eval/matrix-report.js";
import {
  keyOf,
  readLedger,
  recordOf,
  spentIn,
  type SpendRecord,
  type SpendStore,
} from "../../src/eval/period-spend-ledger.js";
import { localDiskStore } from "../../src/eval/period-spend-store.js";

const issuesOf = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.success ? [] : (result.error?.issues ?? []).map((one) => one.message);

describe("gates.yaml: the lines of #726", () => {
  it.each([
    [{ maxSpend: "1.5 USD", window: "calendar-day" }],
    [{ maxTokens: 1, window: "calendar-week" }],
    [{ maxSpend: "2 USD", maxTokens: 9, window: "calendar-month" }],
    [{ maxTokens: 1, window: "48h" }],
    [{ maxTokens: 1, window: "10d" }],
    [{ maxSpend: "12.25 USD", window: "1d" }],
  ])("a period limit %j is read", (lines) => {
    expect(periodLines.safeParse(lines).success).toBe(true);
  });

  it.each([
    [{ window: "7d" }, "a period limit names maxSpend, maxTokens or both"],
    [{ maxTokens: 0, window: "7d" }, "Too small"],
    [{ maxTokens: 1.5, window: "7d" }, "expected int"],
    [{ maxSpend: "1 usd", window: "7d" }, "Invalid string"],
    [{ maxSpend: "USD 1", window: "7d" }, "Invalid string"],
    [{ maxSpend: "1. USD", window: "7d" }, "Invalid string"],
    [{ maxSpend: "x1 USD", window: "7d" }, "Invalid string"],
    [{ maxSpend: "1 USD x", window: "7d" }, "Invalid string"],
    [{ maxTokens: 1, window: "0d" }, "Invalid"],
    [{ maxTokens: 1, window: "07d" }, "Invalid"],
    [{ maxTokens: 1, window: "7w" }, "Invalid"],
    [{ maxTokens: 1, window: "d" }, "Invalid"],
    [{ maxTokens: 1, window: "x7d" }, "Invalid"],
    [{ maxTokens: 1, window: "7dx" }, "Invalid"],
    [{ maxTokens: 1, window: "calendar-year" }, "Invalid"],
    [{ maxTokens: 1, window: "7d", every: 1 }, "Unrecognized key"],
  ])("a period limit %j is refused", (lines, said) => {
    expect(issuesOf(periodLines.safeParse(lines)).join("; ")).toContain(said);
  });

  it.each([
    [{ kind: "local-disk" }],
    [{ kind: "local-disk", prefix: ".agboss/x" }],
    [{ kind: "local-disk", prefix: ".agboss/a/b_c-1.d" }],
    [{ kind: "local-disk", prefix: ".agboss/.hidden" }],
    [{ kind: "s3", bucket: "acme-spend" }],
    [{ kind: "s3", bucket: "acme", prefix: "a/b/c" }],
    [
      {
        kind: "s3",
        bucket: "a.b",
        region: "eu-west-1",
        endpoint: "https://minio.test:9000",
        prefix: "team/spend_1",
      },
    ],
  ])("a spend store %j is read", (lines) => {
    expect(spendStoreLines.safeParse(lines).success).toBe(true);
  });

  it.each([
    [{ kind: "local-disk", prefix: ".agboss" }],
    [{ kind: "local-disk", prefix: ".agboss/" }],
    [{ kind: "local-disk", prefix: ".agboss/./x" }],
    [{ kind: "local-disk", prefix: ".agboss/.." }],
    [{ kind: "local-disk", prefix: ".agboss/../x" }],
    [{ kind: "local-disk", prefix: ".agboss/x/." }],
    [{ kind: "local-disk", prefix: "x/.agboss/y" }],
    [{ kind: "local-disk", prefix: ".agboss/a b" }],
    [{ kind: "local-disk", prefix: ".agboss/a//b" }],
  ])("a local folder %j outside .agboss/ is refused", (lines) => {
    expect(issuesOf(spendStoreLines.safeParse(lines))).toEqual([
      "a folder under .agboss/ (the policy never signs it, git never tracks it)",
    ]);
  });

  it.each([
    [{ kind: "s3", bucket: "ab" }, "an S3 bucket name"],
    [{ kind: "s3", bucket: "Acme" }, "an S3 bucket name"],
    [{ kind: "s3", bucket: "-acme" }, "an S3 bucket name"],
    [{ kind: "s3", bucket: "acme-" }, "an S3 bucket name"],
    [{ kind: "s3", bucket: "ac_me" }, "an S3 bucket name"],
    [{ kind: "s3", bucket: "x-acme" + "a".repeat(60) }, "an S3 bucket name"],
    [{ kind: "s3", bucket: "acme", prefix: "/a" }, "a key prefix"],
    [{ kind: "s3", bucket: "acme", prefix: "a/" }, "a key prefix"],
    [{ kind: "s3", bucket: "acme", prefix: "a//b" }, "a key prefix"],
    [{ kind: "s3", bucket: "acme", prefix: "a b" }, "a key prefix"],
    [{ kind: "s3", bucket: "acme", region: "" }, "Too small"],
    [{ kind: "s3", bucket: "acme", endpoint: "minio" }, "Invalid URL"],
    [{ kind: "s3", bucket: "acme", secret: "x" }, "Unrecognized key"],
    [{ kind: "local-disk", bucket: "acme" }, "Unrecognized key"],
  ])("a spend store %j is refused", (lines, said) => {
    expect(issuesOf(spendStoreLines.safeParse(lines)).join("; ")).toContain(said);
  });

  it("notify names a channel and how it dedupes", () => {
    for (const channel of ["github", "slack", "telegram"])
      expect(notifyLines.safeParse({ channel }).success).toBe(true);
    expect(notifyLines.safeParse({ channel: "github", dedupeBy: "none" }).success).toBe(true);
    expect(notifyLines.safeParse({ channel: "github", dedupeBy: "gate-and-suite" }).success).toBe(
      true,
    );
    expect(notifyLines.safeParse({ channel: "email" }).success).toBe(false);
    expect(notifyLines.safeParse({ channel: "github", dedupeBy: "suite" }).success).toBe(false);
    expect(notifyLines.safeParse({ channel: "github", webhook: "x" }).success).toBe(false);
  });

  it("a shadow verdict's shares are from 0 to 1, its least replays a whole number from 1, and one limit at least", () => {
    for (const share of [0, 0.5, 1])
      for (const key of [
        "maxNewErrorRate",
        "maxDivergedBoundaryRate",
        "maxRouteChangedRate",
        "maxJudgePassRateDrop",
      ])
        expect(shadowLines.safeParse({ [key]: share }).success, `${key} ${String(share)}`).toBe(
          true,
        );
    for (const share of [-0.01, 1.01])
      for (const key of [
        "maxNewErrorRate",
        "maxDivergedBoundaryRate",
        "maxRouteChangedRate",
        "maxJudgePassRateDrop",
      ])
        expect(shadowLines.safeParse({ [key]: share }).success, `${key} ${String(share)}`).toBe(
          false,
        );
    expect(shadowLines.safeParse({ maxNewErrorRate: 0, minReplayed: 1 }).success).toBe(true);
    expect(shadowLines.safeParse({ maxNewErrorRate: 0, minReplayed: 0 }).success).toBe(false);
    expect(shadowLines.safeParse({ maxNewErrorRate: 0, minReplayed: 1.5 }).success).toBe(false);
    expect(issuesOf(shadowLines.safeParse({ minReplayed: 3 }))).toEqual([
      "a shadow verdict names at least one limit",
    ]);
    expect(issuesOf(shadowLines.safeParse({}))).toEqual([
      "a shadow verdict names at least one limit",
    ]);
    expect(shadowLines.safeParse({ maxNewErrorRate: 0, extra: 1 }).success).toBe(false);
  });
});

const REPORT = {
  kind: "agboss.shadow-replay",
  schemaVersion: 1,
  profile: "next",
  replayed: 10,
  notReplayed: 0,
  divergence: { "new-error": 1, "diverged-boundary": 2, "route-changed": 3 },
};
const text = (over: Record<string, unknown> = {}): string => JSON.stringify({ ...REPORT, ...over });

describe("the shadow report as the gate reads it", () => {
  it("reads a report of the candidate, and only the fields it needs", () => {
    expect(
      shadowReportOfText(text({ extra: true }), "r.json", "next", { maxNewErrorRate: 0.5 }),
    ).toEqual(REPORT);
  });

  it.each([
    ["a negative count", { replayed: -1 }],
    ["a count that is no whole number", { replayed: 1.5 }],
    [
      "a divergence that is not counted",
      { divergence: { "new-error": 1, "diverged-boundary": 2 } },
    ],
    [
      "a negative divergence",
      { divergence: { "new-error": -1, "diverged-boundary": 0, "route-changed": 0 } },
    ],
    ["another schema", { schemaVersion: 2 }],
    ["a profile that is no text", { profile: 3 }],
    [
      "a judge rate above 1",
      { judges: [{ judge: "j", judged: 1, keptPassRate: 1.5, candidatePassRate: 0 }] },
    ],
    [
      "a judge rate below 0",
      { judges: [{ judge: "j", judged: 1, keptPassRate: -0.1, candidatePassRate: 0 }] },
    ],
    ["a judge with no name", { judges: [{ judged: 1, keptPassRate: 1, candidatePassRate: 0 }] }],
    [
      "a measured judge with no kept rate",
      { judges: [{ judge: "j", judged: 1, keptPassRate: null, candidatePassRate: 0 }] },
    ],
    [
      "a measured judge with no candidate rate",
      { judges: [{ judge: "j", judged: 1, keptPassRate: 0, candidatePassRate: null }] },
    ],
    [
      "an unmeasured judge with rates",
      { judges: [{ judge: "j", judged: 0, keptPassRate: 1, candidatePassRate: 1 }] },
    ],
  ])("refuses %s", (_name, over) => {
    expect(() =>
      shadowReportOfText(text(over), "r.json", "next", { maxNewErrorRate: 0.5 }),
    ).toThrow("r.json is not an agboss.shadow-replay report of version 1");
  });

  it("a report exactly at minReplayed is enough; one below is not", () => {
    expect(() =>
      shadowReportOfText(text(), "r.json", "next", { maxNewErrorRate: 1, minReplayed: 10 }),
    ).not.toThrow();
    expect(() =>
      shadowReportOfText(text(), "r.json", "next", { maxNewErrorRate: 1, minReplayed: 11 }),
    ).toThrow("r.json replayed 10 executions, fewer than the 11 the gate reads from");
  });

  it("a judge limit needs a judge measured on both sides: none, an empty list or only unmeasured judges are no evidence", () => {
    const lines = { maxJudgePassRateDrop: 0.1 };
    const said = "r.json measured no judge on both sides";
    expect(() => shadowReportOfText(text(), "r.json", "next", lines)).toThrow(said);
    expect(() => shadowReportOfText(text({ judges: [] }), "r.json", "next", lines)).toThrow(said);
    const unmeasured = [{ judge: "j", judged: 0, keptPassRate: null, candidatePassRate: null }];
    expect(() => shadowReportOfText(text({ judges: unmeasured }), "r.json", "next", lines)).toThrow(
      said,
    );
    const one = [...unmeasured, { judge: "k", judged: 1, keptPassRate: 1, candidatePassRate: 1 }];
    expect(() => shadowReportOfText(text({ judges: one }), "r.json", "next", lines)).not.toThrow();
    expect(() =>
      shadowReportOfText(text(), "r.json", "next", { maxNewErrorRate: 0.1 }),
    ).not.toThrow();
  });

  it("the refusal is the gate's, exit 7", () => {
    try {
      shadowReportOfText("{", "r.json", "next", { maxNewErrorRate: 0.5 });
    } catch (error) {
      expect(error).toBeInstanceOf(CliError);
      expect([(error as CliError).kind, (error as CliError).code]).toEqual([
        "gate",
        "gate.shadow-report-invalid",
      ]);
    }
    expect.assertions(2);
  });

  it("breaches: every share past its limit, at the limit holds, a limit not set reads nothing", () => {
    const report = REPORT as GateShadowReport;

    expect(
      shadowBreachesOf(report, {
        maxNewErrorRate: 0.1,
        maxDivergedBoundaryRate: 0.2,
        maxRouteChangedRate: 0.3,
      }),
    ).toEqual([]);
    expect(shadowBreachesOf(report, { maxNewErrorRate: 0.09 })).toEqual([
      "shadow new-error rate 0.1000 > maxNewErrorRate 0.09",
    ]);
    expect(shadowBreachesOf(report, { maxDivergedBoundaryRate: 0.19 })).toEqual([
      "shadow diverged-boundary rate 0.2000 > maxDivergedBoundaryRate 0.19",
    ]);
    expect(shadowBreachesOf(report, { maxRouteChangedRate: 0 })).toEqual([
      "shadow route-changed rate 0.3000 > maxRouteChangedRate 0",
    ]);
    expect(shadowBreachesOf(report, { maxJudgePassRateDrop: 0 })).toEqual([]);
  });

  it("a judge's drop past its limit breaches; at the limit, unmeasured or with a side missing it does not", () => {
    const judges = [
      { judge: "fell", judged: 4, keptPassRate: 0.75, candidatePassRate: 0.25 },
      { judge: "even", judged: 4, keptPassRate: 0.75, candidatePassRate: 0.5 },
      { judge: "rose", judged: 4, keptPassRate: 0.25, candidatePassRate: 1 },
      { judge: "none", judged: 0, keptPassRate: 0.9, candidatePassRate: 0 },
    ];

    expect(
      shadowBreachesOf({ ...REPORT, judges } as GateShadowReport, { maxJudgePassRateDrop: 0.25 }),
    ).toEqual([
      "shadow judge fell pass rate 0.7500 → 0.2500 (−0.5000) > maxJudgePassRateDrop 0.25",
    ]);
  });
});

/** A matrix report of one candidate, with the comparisons and cohorts given. */
const matrix = (over: Partial<MatrixReport> = {}): MatrixReport =>
  asFixture<MatrixReport>({ comparisons: [], slices: [], ...over });
const comparison = (suite: string, regressed: string[], pareto: { metric: string }[] = []) => ({
  profile: "next",
  suite,
  comparison: { regressed, pareto },
});

describe("the matrix's verdict", () => {
  it("names the regressed cases (five at most), the Pareto budgets, the regressed cohorts", () => {
    const report = matrix({
      comparisons: asFixture<MatrixReport["comparisons"]>([
        comparison(
          "a-suite",
          ["c1", "c2", "c3", "c4", "c5", "c6"],
          [{ metric: "cost" }, { metric: "latency" }],
        ),
        comparison("b-suite", []),
      ]),
      slices: asFixture<MatrixReport["slices"]>([
        {
          profile: "next",
          cohort: "intent:x",
          cases: 2,
          baseRate: 1,
          candidateRate: 0.5,
          isRegressed: true,
        },
        {
          profile: "next",
          cohort: "*",
          cases: 2,
          baseRate: 1,
          candidateRate: 0.5,
          isRegressed: false,
        },
      ]),
    });

    expect(matrixBreachesOf(report, { baseUsd: 1, candidateUsd: 1 }, 0)).toEqual([
      "a-suite: 6 case(s) regressed — c1, c2, c3, c4, c5",
      "a-suite: the cost budget moved past its pareto limit",
      "a-suite: the latency budget moved past its pareto limit",
      "cohort intent:x: pass rate 1.0000 → 0.5000 past its tolerance",
    ]);
  });

  it("a comparison saved with no Pareto list reads as none", () => {
    const report = matrix({
      comparisons: asFixture<MatrixReport["comparisons"]>([
        { profile: "next", suite: "s", comparison: { regressed: [] } },
      ]),
    });

    expect(matrixBreachesOf(report, { baseUsd: 1, candidateUsd: 1 }, undefined)).toEqual([]);
  });

  it("the cost: past maxCostIncreasePct breaches, at it holds, with no limit nothing does; a free base makes any cost infinite", () => {
    expect(matrixBreachesOf(matrix(), { baseUsd: 2, candidateUsd: 3 }, 49.9)).toEqual([
      "the candidate's executions cost $3.0000 against $2.0000 (+50.0%) > maxCostIncreasePct 49.9",
    ]);
    expect(matrixBreachesOf(matrix(), { baseUsd: 2, candidateUsd: 3 }, 50)).toEqual([]);
    expect(matrixBreachesOf(matrix(), { baseUsd: 2, candidateUsd: 300 }, undefined)).toEqual([]);
    expect(matrixBreachesOf(matrix(), { baseUsd: 0, candidateUsd: 0.5 }, 1000)).toEqual([
      "the candidate's executions cost $0.5000 against $0.0000 (+∞%) > maxCostIncreasePct 1000",
    ]);
    expect(costIncreasePctOf(0, 0)).toBe(0);
    expect(costIncreasePctOf(0, 0.01)).toBe(Infinity);
    expect(costIncreasePctOf(4, 2)).toBe(-50);
  });

  it("a profile's cost is its executions', the judges left out", () => {
    const reports = asFixture<EvalRunReport[]>([
      { spend: { executionUsd: 0.25, judgeUsd: 9, totalUsd: 9.25 } },
      { spend: { executionUsd: 0.5, judgeUsd: 9, totalUsd: 9.5 } },
    ]);

    expect(executionUsdOf(reports)).toBe(0.75);
    expect(executionUsdOf([])).toBe(0);
  });

  it("a regression is exit 5, every breach in its message", () => {
    const failure = modelSwitchRegressed(["a", "b"]);

    expect([failure.kind, failure.code, failure.message]).toEqual([
      "quality",
      "eval.model-switch-regressed",
      "a; b",
    ]);
  });
});

const target = (
  policy: GatesPolicy | undefined,
  trigger: GateDataTarget["trigger"] = "pull-request",
): GateDataTarget => asFixture<GateDataTarget>({ policy, trigger });

describe("[gate.period-budget-needs-store]", () => {
  it("a limit with no store is one problem, named in gates.yaml", async () => {
    expect(
      await periodBudgetProblems(
        target({ eval: { maxSpendPerPeriod: { maxTokens: 1, window: "1d" } } }),
      ),
    ).toEqual([
      {
        file: "gates.yaml",
        code: "gate.period-budget-needs-store",
        message:
          "maxSpendPerPeriod limits the pull-request gate's evals and gates.yaml names no spendStore to keep the period's spend in: add spendStore: { kind: local-disk } (a persistent runner) or { kind: s3, bucket: <name> } (runners that share nothing)",
      },
    ]);
  });

  it("no policy, no limit, or a store: nothing", async () => {
    expect(await periodBudgetProblems(target(undefined))).toEqual([]);
    expect(await periodBudgetProblems(target({}))).toEqual([]);
    expect(
      await periodBudgetProblems(
        target({
          spendStore: { kind: "local-disk" },
          gates: { "pull-request": { maxSpendPerPeriod: { maxTokens: 1, window: "1d" } } },
        }),
      ),
    ).toEqual([]);
  });

  it("the limit is the trigger's own or the project's; another gate's is not this one's", () => {
    const schedule: GatesPolicy = {
      gates: { schedule: { maxSpendPerPeriod: { maxTokens: 1, window: "1d" } } },
    };

    expect(hasPeriodLimit(schedule, "schedule")).toBe(true);
    expect(hasPeriodLimit(schedule, "pull-request")).toBe(false);
    expect(hasPeriodLimit({}, "pull-request")).toBe(false);
    expect(
      hasPeriodLimit({ eval: { maxSpendPerPeriod: { maxTokens: 1, window: "1d" } } }, "release"),
    ).toBe(true);
    expect(PERIOD_BUDGET_CHECK).toMatchObject({ name: "period-budget", stage: "gate" });
    expect(PERIOD_BUDGET_CHECK.declaredBy?.(schedule, "schedule")).toBe(true);
    expect(PERIOD_BUDGET_CHECK.runAsData).toBe(periodBudgetProblems);
  });
});

describe("the period's caps and the clamped policy", () => {
  it("a cap carries only the limits it sets", () => {
    expect(
      periodCapsOf(
        { gates: { release: { maxSpendPerPeriod: { maxSpend: "2 USD", window: "1d" } } } },
        "release",
      ),
    ).toStrictEqual([{ scope: "gate", window: "1d", maxSpendUsd: 2 }]);
    expect(
      periodCapsOf({ eval: { maxSpendPerPeriod: { maxTokens: 3, window: "7d" } } }, "release"),
    ).toStrictEqual([{ scope: "project", window: "7d", maxTokens: 3 }]);
    expect(periodCapsOf({ gates: {} }, "release")).toStrictEqual([]);
  });

  it("clamps the trigger's eval lines and keeps every other line", () => {
    const policy: GatesPolicy = {
      tests: { required: true },
      gates: { schedule: { eval: { maxTokens: 50, mode: "stability" } }, release: {} },
    };

    expect(clampedPolicy(policy, "schedule", { usd: 0.1234567, tokens: 7 })).toStrictEqual({
      tests: { required: true },
      gates: {
        schedule: { eval: { maxTokens: 7, mode: "stability", maxSpend: "0.123456 USD" } },
        release: {},
      },
    });
    expect(
      clampedPolicy(policy, "schedule", { usd: undefined, tokens: 7 }).gates?.schedule?.eval,
    ).toStrictEqual({
      maxTokens: 7,
      mode: "stability",
    });
    expect(clampedPolicy({}, "release", { usd: 3, tokens: 1 }).gates?.release?.eval).toStrictEqual({
      maxTokens: 1,
      maxSpend: "3 USD",
    });
  });
});

describe("the spend of a stage", () => {
  it("is the shared meter's last word, else a suite's own total; none is $0", () => {
    const reports = asFixture<EvalRunReport[]>([
      { spend: { totalUsd: 9 }, budget: { spentUsd: 0.5, spentTokens: 100 } },
      { spend: { totalUsd: 9 }, budget: { spentUsd: 0.75, spentTokens: 140 } },
    ]);
    const unmetered = asFixture<EvalRunReport[]>([
      { spend: { totalUsd: 0.25 } },
      { spend: { totalUsd: 0.5 } },
    ]);

    expect(spentOfReports(reports)).toEqual({ usd: 0.75, tokens: 140 });
    expect(spentOfReports(unmetered)).toEqual({ usd: 0.5, tokens: 0 });
    expect(spentOfReports([])).toEqual({ usd: 0, tokens: 0 });
  });
});

const contextOf = (
  values: Record<string, string> = {},
  positionals: string[] = ["run", "model-switch"],
  cwd = "/",
) =>
  asFixture<CommandContext>({
    values,
    positionals,
    io: { cwd, env: {} },
    say: () => undefined,
    warn: () => undefined,
  });

describe("the model-switch gate's command line", () => {
  it("reads the two profiles of model-switch", () => {
    expect(
      switchProfilesOf(
        contextOf({ "base-profile": "a", "candidate-profile": "b" }),
        "model-switch",
      ),
    ).toEqual({ base: "a", candidate: "b" });
    expect(switchProfilesOf(contextOf(), "pull-request")).toBeUndefined();
  });

  it.each([
    [
      {},
      "usage.missing-option",
      "the model-switch gate compares two profiles: --base-profile <A> --candidate-profile <B> — see agboss help gate run",
    ],
    [
      { "base-profile": "a", "candidate-profile": "a" },
      "usage.option-value",
      '--base-profile and --candidate-profile both name "a": a switch compares two profiles — see agboss help gate run',
    ],
  ])("refuses %j", (values, code, message) => {
    for (const positionals of [["run", "model-switch"], []]) {
      const call = () => switchProfilesOf(contextOf(values, positionals), "model-switch");
      expect(call).toThrow(message);
      expect(call).toThrow(expect.objectContaining({ code, kind: "usage" }) as Error);
    }
  });

  it.each(["base-profile", "candidate-profile", "shadow-report"])(
    "--%s on another trigger is refused",
    (name) => {
      expect(() => switchProfilesOf(contextOf({ [name]: "x" }), "release")).toThrow(
        `option --${name} belongs to the model-switch gate, not release — see agboss help gate run`,
      );
    },
  );

  it("reads the report against the folder it was run in, and refuses a missing one or one committed below it", () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-switch-input-"));
    mkdirSync(join(cwd, "out"));
    writeFileSync(join(cwd, "out", "r.json"), text());

    expect(
      shadowOf(
        contextOf({ "shadow-report": "out/r.json" }, [], cwd),
        { maxNewErrorRate: 1 },
        "next",
      ),
    ).toEqual(REPORT);
    expect(() => shadowOf(contextOf({}, [], cwd), { maxNewErrorRate: 1 }, "next")).toThrow(
      "gates.model-switch.shadow needs the candidate's report: --shadow-report <file> of agboss eval shadow-replay --profile <candidate> --report <file>",
    );
    expect(() =>
      shadowOf(
        contextOf({ "shadow-report": "gone.json" }, [], cwd),
        { maxNewErrorRate: 1 },
        "next",
      ),
    ).toThrow("gone.json is not there");
  });
});

describe("the model-switch stage on its own", () => {
  it("a stage that throws what is not the gate's own error lets it through", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-switch-stage-"));
    mkdirSync(join(cwd, "report.json"));
    const policy: GatesPolicy = { gates: { "model-switch": { shadow: { maxNewErrorRate: 0.5 } } } };

    await expect(
      modelSwitchStage(contextOf({ "shadow-report": "report.json" }, [], cwd), policy, {
        base: "a",
        candidate: "b",
      }),
    ).rejects.toThrow("EISDIR");
    await expect(
      gatedEvalStage(
        contextOf(
          { "base-profile": "a", "candidate-profile": "b", "shadow-report": "report.json" },
          [],
          cwd,
        ),
        "model-switch",
        policy,
        NO_HOLDOUT,
      ),
    ).rejects.toThrow("EISDIR");
  });

  it("a policy with no switch lines runs nothing and passes nothing it was not asked", async () => {
    for (const policy of [{}, { gates: {} }] as GatesPolicy[]) {
      const stage = await modelSwitchStage(contextOf(), policy, { base: "a", candidate: "b" });
      expect(stage.report).toEqual({ stage: "eval", status: "passed", exitCode: 0 });
      expect(stage.warnings).toEqual([]);
      expect(stage.spent).toEqual({ usd: 0, tokens: 0 });
    }
  });

  it("a report committed in a folder of the project is no evidence", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "agboss-switch-committed-"));
    mkdirSync(join(cwd, "out"));
    writeFileSync(join(cwd, "out", "r.json"), text());
    execFileSync("git", ["init", "-q"], { cwd });
    execFileSync("git", ["add", "out/r.json"], { cwd });

    expect(() =>
      shadowOf(
        contextOf({ "shadow-report": "out/r.json" }, [], cwd),
        { maxNewErrorRate: 1 },
        "next",
      ),
    ).toThrow("out/r.json is committed to the repository");
  });

  it("the gate's own error is the stage's stop, with its exit code", async () => {
    const stage = await gatedEvalStage(
      contextOf({ "base-profile": "a" }),
      "model-switch",
      { gates: { "model-switch": { shadow: { maxNewErrorRate: 0 } } } },
      NO_HOLDOUT,
    );

    expect(stage.report).toEqual({ stage: "eval", status: "failed", exitCode: 2 });
    expect(stage.stop?.failure.code).toBe("usage.missing-option");
  });

  it("asks for the stage on its eval lines, or on model-switch for its shadow verdict alone", () => {
    const shadowOnly: GatesPolicy = {
      gates: { "model-switch": { shadow: { maxNewErrorRate: 0 } } },
    };

    expect(asksGatedEval(shadowOnly, "model-switch")).toBe(true);
    expect(asksGatedEval(shadowOnly, "pull-request")).toBe(false);
    expect(asksGatedEval({}, "model-switch")).toBe(false);
    expect(asksGatedEval({ gates: {} }, "model-switch")).toBe(false);
    expect(asksGatedEval({ gates: { schedule: { eval: { maxTokens: 1 } } } }, "schedule")).toBe(
      true,
    );
  });
});

describe("the suites of a switch", () => {
  const runOf = (fixture: string) =>
    asFixture<CommandContext>({
      command: "gate",
      values: { application: new URL(`../fixtures/cli/${fixture}`, import.meta.url).pathname },
      positionals: [],
      io: { cwd: "/", env: {}, registerTypeScript: false },
      say: () => undefined,
      warn: () => undefined,
    });
  const planOf = (suites?: readonly string[]) =>
    evalPlanOf(
      asFixture<GatesPolicy>({
        gates: {
          "model-switch": { eval: { maxTokens: 1, ...(suites === undefined ? {} : { suites }) } },
        },
      }),
      "model-switch",
    );

  it("are the suites of a workflow; an application of suites of one node has none to compare", async () => {
    const workflows = runOf("gate-eval/gate-eval.application.ts");
    const loaded = await loadCliApplication(workflows, { projectEnv: false });
    expect(
      (await switchSuitesOf(workflows, loaded, planOf())).map((one) => one.name).sort(),
    ).toEqual(["second-eval-suite", "steady-eval-suite"]);
    await expect(
      switchSuitesOf(workflows, loaded, planOf(["steady-eval-suite", "gone-a", "gone-b"])),
    ).rejects.toThrow(
      "gates.model-switch.eval.suites names gone-a, gone-b, which the application has no eval suite of a workflow of",
    );

    const nodes = runOf("holdout/holdout.application.ts");
    await expect(
      switchSuitesOf(nodes, await loadCliApplication(nodes, { projectEnv: false }), planOf()),
    ).rejects.toThrow("gates.model-switch.eval selects no eval suite of a workflow");
  });
});

describe("the period guard's boundaries", () => {
  const now = new Date("2026-12-10T10:00:00.000Z");
  const record = (over: Partial<SpendRecord>): SpendRecord => ({
    kind: "agboss.eval-spend",
    schemaVersion: 1,
    gate: "schedule",
    invocation: "old",
    phase: "settled",
    reservedAt: now.toISOString(),
    runId: "1",
    attempt: 1,
    spentUsd: 0,
    spentTokens: 0,
    ...over,
  });
  function memory(seeded: readonly SpendRecord[] = []) {
    const objects = new Map<string, string>(
      seeded.map((one) => [keyOf(".agboss/eval-spend", one), JSON.stringify(one)]),
    );
    const store: SpendStore = {
      create: (key, body) => {
        objects.set(key, body);
        return Promise.resolve();
      },
      keys: (prefix) =>
        Promise.resolve([...objects.keys()].filter((one) => one.startsWith(prefix))),
      read: (key) => Promise.resolve(objects.get(key)),
    };
    const records = (): SpendRecord[] =>
      [...objects.values()].map((one) => JSON.parse(one) as SpendRecord);
    return { store, records };
  }
  const contextWith = (trustedEnv: NodeJS.ProcessEnv = {}) =>
    asFixture<CommandContext>({ io: { cwd: "/", env: {}, trustedEnv }, warn: () => undefined });
  const policyOf = (
    gate: Record<string, unknown>,
    project?: Record<string, unknown>,
  ): GatesPolicy =>
    asFixture<GatesPolicy>({
      spendStore: { kind: "local-disk" },
      ...(project === undefined ? {} : { eval: { maxSpendPerPeriod: project } }),
      gates: { schedule: { eval: { maxTokens: 100, maxSpend: "1 USD" }, maxSpendPerPeriod: gate } },
    });
  const ok = () => Promise.resolve({ spent: { usd: 0, tokens: 0 } });

  it("nothing left in USD is exit 8 at $0, naming the gate's limit; a cent left runs", async () => {
    const spent = memory([record({ spentUsd: 5 })]);
    await expect(
      periodBudgeted(
        contextWith(),
        "schedule",
        policyOf({ maxSpend: "5 USD", window: "calendar-month" }),
        ok,
        now,
        spent.store,
      ),
    ).rejects.toThrow(
      "the gates.schedule.maxSpendPerPeriod limit of the calendar-month window is spent ($5.0000, 0 tokens of $5): no model was called",
    );
    await expect(
      periodBudgeted(
        contextWith(),
        "schedule",
        policyOf({ maxSpend: "5 USD", window: "calendar-month" }),
        ok,
        now,
        spent.store,
      ),
    ).rejects.toMatchObject({ code: "eval.period-budget-exceeded", kind: "eval-blocked" });
    const cent = memory([record({ spentUsd: 4.99 })]);
    await periodBudgeted(
      contextWith(),
      "schedule",
      policyOf({ maxSpend: "5 USD", window: "calendar-month" }),
      ok,
      now,
      cent.store,
    );
    expect(
      cent.records().find((one) => one.phase === "reserved" && one.invocation !== "old")?.spentUsd,
    ).toBeCloseTo(0.01, 6);
  });

  it("a limit in tokens alone says only its tokens", async () => {
    const none = memory([record({ spentTokens: 10 })]);
    await expect(
      periodBudgeted(
        contextWith(),
        "schedule",
        policyOf({ maxTokens: 10, window: "1d" }),
        ok,
        now,
        none.store,
      ),
    ).rejects.toThrow("($0.0000, 10 tokens of 10 tokens): no model was called");
  });

  it("a token left runs, none does not; the project's limit names eval and both its limits", async () => {
    const one = memory([record({ spentTokens: 9 })]);
    await periodBudgeted(
      contextWith(),
      "schedule",
      policyOf({ maxTokens: 10, window: "1d" }),
      ok,
      now,
      one.store,
    );
    expect(
      one.records().find((rec) => rec.phase === "reserved" && rec.invocation !== "old")
        ?.spentTokens,
    ).toBe(1);

    const none = memory([record({ spentTokens: 10, spentUsd: 0.5 })]);
    await expect(
      periodBudgeted(
        contextWith(),
        "schedule",
        policyOf(
          { maxTokens: 1000, window: "1d" },
          { maxSpend: "9 USD", maxTokens: 10, window: "7d" },
        ),
        ok,
        now,
        none.store,
      ),
    ).rejects.toThrow(
      "the eval.maxSpendPerPeriod limit of the 7d window is spent ($0.5000, 10 tokens of $9 and 10 tokens): no model was called",
    );
  });

  it("a window spent exactly to its limit by the run's own reservation is not over it", async () => {
    const exact = memory([record({ spentUsd: 4 })]);
    const ran = await periodBudgeted(
      contextWith(),
      "schedule",
      policyOf({ maxSpend: "5 USD", window: "1d" }),
      () => Promise.resolve({ spent: { usd: 1, tokens: 1 } }),
      now,
      exact.store,
    );
    expect(ran.spent).toEqual({ usd: 1, tokens: 1 });
  });

  it("either cap past its limit after the reservation backs the run off", async () => {
    const tokens = memory();
    const raced: SpendStore = {
      ...tokens.store,
      create: async (key, body) => {
        await tokens.store.create(key, body);
        if (key.endsWith("-reserved.json"))
          await tokens.store.create(
            keyOf(".agboss/eval-spend", record({ invocation: "racer" })),
            JSON.stringify(record({ invocation: "racer", phase: "reserved", spentTokens: 950 })),
          );
      },
    };

    await expect(
      periodBudgeted(
        contextWith(),
        "schedule",
        policyOf({ maxSpend: "100 USD", window: "1d" }, { maxTokens: 1000, window: "1d" }),
        ok,
        now,
        raced,
      ),
    ).rejects.toThrow("another gate run reserved the same period limit at the same time");
  });

  it.each([
    ["1", 1],
    ["3", 3],
    ["0", 1],
    ["-2", 1],
    ["2.5", 1],
    ["x", 1],
  ])("GITHUB_RUN_ATTEMPT %s is attempt %d", async (given, attempt) => {
    const ledger = memory();

    await periodBudgeted(
      contextWith({ GITHUB_RUN_ATTEMPT: given, GITHUB_RUN_ID: "77" }),
      "schedule",
      policyOf({ maxTokens: 10, window: "1d" }),
      ok,
      now,
      ledger.store,
    );

    expect(ledger.records().map((one) => [one.runId, one.attempt])).toEqual([
      ["77", attempt],
      ["77", attempt],
    ]);
  });

  it("a limit with no store never runs, naming the rule", async () => {
    await expect(
      periodBudgeted(
        contextWith(),
        "schedule",
        {
          gates: {
            schedule: { eval: { maxTokens: 1 }, maxSpendPerPeriod: { maxTokens: 1, window: "1d" } },
          },
        },
        ok,
      ),
    ).rejects.toThrow("maxSpendPerPeriod needs spendStore: see [gate.period-budget-needs-store]");
  });

  it("an s3 ledger goes through the fetch the process was handed, signed with the trusted credentials", async () => {
    const seen: { url: string; authorization: string }[] = [];
    const fetcher = ((input: string | URL, init: RequestInit = {}) => {
      seen.push({
        url: String(input),
        authorization: (init.headers as Record<string, string>).authorization ?? "",
      });
      return Promise.resolve(
        init.method === "PUT"
          ? new Response("")
          : new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"),
      );
    }) as typeof fetch;
    const context = asFixture<CommandContext>({
      io: {
        cwd: "/",
        env: {},
        fetch: fetcher,
        trustedEnv: {
          AWS_REGION: "eu-west-1",
          AWS_ACCESS_KEY_ID: "AKID",
          AWS_SECRET_ACCESS_KEY: "s",
        },
      },
      warn: () => undefined,
    });
    const policy = asFixture<GatesPolicy>({
      spendStore: { kind: "s3", bucket: "acme-spend" },
      gates: {
        schedule: { eval: { maxTokens: 10 }, maxSpendPerPeriod: { maxTokens: 10, window: "1d" } },
      },
    });

    await periodBudgeted(context, "schedule", policy, ok, now);

    expect(seen.length).toBeGreaterThan(2);
    expect(
      seen.every((one) => one.url.startsWith("https://acme-spend.s3.eu-west-1.amazonaws.com")),
    ).toBe(true);
    expect(seen.every((one) => one.authorization.includes("Credential=AKID/"))).toBe(true);
  });
});

describe("the ledger's edges", () => {
  it("a record at the window's very first instant counts", () => {
    const at = new Date("2026-12-10T10:00:00.000Z");
    const first: SpendRecord = {
      kind: "agboss.eval-spend",
      schemaVersion: 1,
      gate: "g",
      invocation: "i",
      phase: "settled",
      reservedAt: "2026-12-01T00:00:00.000Z",
      runId: "r",
      attempt: 1,
      spentUsd: 2,
      spentTokens: 3,
    };

    expect(spentIn([first], { scope: "gate", window: "calendar-month" }, "g", at)).toEqual({
      usd: 2,
      tokens: 3,
    });
  });

  it("a long or odd CI run id is folded to 64 safe characters", () => {
    const key = keyOf("p", {
      kind: "agboss.eval-spend",
      schemaVersion: 1,
      gate: "g",
      invocation: "i",
      phase: "reserved",
      reservedAt: "2026-12-10T10:00:00.000Z",
      runId: "9".repeat(70),
      attempt: 1,
      spentUsd: 0,
      spentTokens: 0,
    });

    expect(key).toBe(`p/2026-12/20261210T100000000Z-${"9".repeat(64)}-attempt-1-i-reserved.json`);
  });

  it("a count that is text or not finite is no count", () => {
    const base = {
      kind: "agboss.eval-spend",
      schemaVersion: 1,
      gate: "g",
      invocation: "i",
      phase: "settled",
      reservedAt: "2026-12-10T10:00:00.000Z",
      runId: "r",
      attempt: 1,
      spentTokens: 0,
    };
    for (const spentUsd of ["1", Number.POSITIVE_INFINITY, Number.NaN, -0.0001])
      expect(() => recordOf("k", JSON.stringify({ ...base, spentUsd })), String(spentUsd)).toThrow(
        "not an agboss.eval-spend record",
      );
    expect(recordOf("k", JSON.stringify({ ...base, spentUsd: 0 })).spentUsd).toBe(0);
  });

  it("an empty ledger reads as no record", async () => {
    const store: SpendStore = {
      create: () => Promise.resolve(),
      keys: () => Promise.resolve([]),
      read: () => Promise.resolve(undefined),
    };

    expect(
      await readLedger(
        store,
        "p",
        new Date("2026-11-20T00:00:00Z"),
        new Date("2026-12-10T00:00:00Z"),
      ),
    ).toEqual([]);
  });

  it("the local store refuses a link on the way to a record, to create or to list", async () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-link-"));
    const elsewhere = mkdtempSync(join(tmpdir(), "agboss-elsewhere-"));
    mkdirSync(join(root, ".agboss", "x"), { recursive: true });
    symlinkSync(elsewhere, join(root, ".agboss", "x", "2026-12"));
    const store = localDiskStore(root);

    await expect(store.create(".agboss/x/2026-12/a.json", "1")).rejects.toThrow(
      ".agboss/x/2026-12/a.json passes through a link",
    );
    await expect(store.keys(".agboss/x/2026-12/")).rejects.toThrow("passes through a link");
    await expect(store.create(".agboss/y/2026-12/a.json", "1")).resolves.toBeUndefined();
  });
});

describe("the notices' edges", () => {
  it("a switch that failed on its shadow verdict alone is about the stage", () => {
    const outcome = {
      result: { failedStage: "eval", modelSwitch: { shadow: { replayed: 1, breaches: ["x"] } } },
      failure: new CliError("quality", "eval.model-switch-regressed", "x"),
    };

    expect(noticeOf("model-switch", outcome, {})?.subjects).toEqual(["eval"]);
  });

  it("a notice with no CI run says no link", () => {
    expect(
      noticeText(
        {
          trigger: "release",
          failedStage: "tests",
          exitCode: 7,
          code: "tests.command-failed",
          message: "m",
          subjects: ["tests"],
        },
        "tests",
      ),
    ).toBe("agboss gate run release failed at tests (exit 7, tests.command-failed) — tests\n\nm");
  });

  it("GitHub is asked with its media type and JSON", async () => {
    const headers: Record<string, string>[] = [];
    const fetcher = ((_input: string | URL, init: RequestInit = {}) => {
      headers.push(init.headers as Record<string, string>);
      return Promise.resolve(Response.json(init.method === "POST" ? {} : []));
    }) as typeof fetch;

    await toGitHub(
      {
        trigger: "schedule",
        failedStage: "eval",
        exitCode: 5,
        code: "c",
        message: "m",
        subjects: ["s"],
      },
      { channel: "github" },
      { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "a/b" },
      fetcher,
    );

    expect(headers).toEqual([
      {
        authorization: "Bearer t",
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
      {
        authorization: "Bearer t",
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
    ]);
  });

  it("a policy with no gates, or none for the trigger, tells nobody", async () => {
    const failing = { result: {}, failure: new CliError("gate", "gate.failed", "x") };
    const context = asFixture<CommandContext>({ io: { cwd: "/", env: {} } });

    expect(await notified(context, "schedule", {}, failing)).toBe(failing);
    expect(await notified(context, "schedule", { gates: { release: {} } }, failing)).toBe(failing);
  });
});
