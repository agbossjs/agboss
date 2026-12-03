/**
 * #864 — `FastGate` against `StabilityMeasurement`: the first failure ends a case's `1..k` runs and
 * its variants in the fast gate, never in the stability measurement; planned, executed, failed and
 * skipped are kept apart, and a skipped run is neither a pass nor a failure (`pass@k: "unknown"`).
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  CaseComparison,
  CheckStatus,
  EvalCascade,
  EvalRunMode,
  EvalStopReason,
  EvalSuite,
  evalCase,
  customRelation,
  toolCall,
  turn,
  variant,
} from "../../src/eval/index.js";
import { compareEvalRuns } from "../../src/eval/run/compare-runs.js";
import { caseReportOf, summaryOf } from "../../src/eval/run/report.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import type { BuiltApplication } from "../../src/application/create-app.js";
import {
  DeskAgent,
  DeskAnswerDto,
  DeskWorkflowStart,
  EvalDeskApplication,
  GetOrderTool,
  RefundTool,
} from "../flow/fixtures/eval-desk.fixture.js";

/** Variants must run the same tools as the case's own run. */
const sameTools = customRelation((base, variant) =>
  base.tools.join(", ") === variant.tools.join(", ")
    ? true
    : `calls ${variant.tools.join(", ") || "no tool"}, not ${base.tools.join(", ")}`,
);

const refundCase = {
  name: "refund-reworded",
  tenant: { tenantId: "eval-acme", plan: "pro" },
  execution: { userId: "eval-user-1" },
  turns: [turn({ text: "Refund order 7, it arrived broken" })],
  variants: [
    variant({ text: "Order 7 came broken. I want my money back." }, sameTools),
    variant({ text: "Please return the money for order 7." }, sameTools),
  ],
  tools: { required: [toolCall(GetOrderTool, { orderId: "7" }), toolCall(RefundTool)] },
} as const;

@EvalSuite({
  name: "gated-eval-suite",
  start: DeskWorkflowStart,
  cascade: EvalCascade.RunAll,
  cases: [evalCase(refundCase)],
})
class GatedEvalSuite {}

@EvalSuite({
  name: "twice-eval-suite",
  start: DeskWorkflowStart,
  runs: 2,
  cases: [evalCase({ ...refundCase, variants: [] })],
})
class TwiceEvalSuite {}

let environment: TestEnvironment | undefined;

async function evalApp(): Promise<{ env: TestEnvironment; built: BuiltApplication }> {
  const env = await TestEnvironment.of(EvalDeskApplication);
  environment = env;
  return { env, built: await env.newApp() };
}

afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

const answer = (text: string) => replyWith(DeskAnswerDto, { text });
const lookUp = callTool(GetOrderTool, { orderId: "7" });
const refund = callTool(RefundTool, { orderId: "7", amountCents: 5000 });
/** A run that holds: both required calls, then the answer. */
const holds = [lookUp, refund, answer("Refunded.")] as const;

describe("#864: FastGate stops a case at its first failed run", () => {
  it("k = 5, a failure on run 1: 1 executed, 4 skipped, pass^5 false, pass@5 unknown", async () => {
    const { env, built } = await evalApp();
    env.mockModel(DeskAgent).thenReturn(answer("I cannot help."));

    const report = await runSuiteOn(built, GatedEvalSuite, { runs: 5 });

    expect(report.mode).toBe(EvalRunMode.FastGate);
    expect(report.runs).toBe(5);
    expect(report.cases[0]).toMatchObject({
      planned: 5,
      executed: 1,
      passed: 0,
      failed: 1,
      skipped: 4,
      stopReason: EvalStopReason.FastGateFailed,
      passAtK: "unknown",
      passHatK: false,
      isUnstable: false,
    });
    expect(report.cases[0]?.runResults).toHaveLength(1);
    expect(report.summary).toMatchObject({
      passAtK: 0,
      passAtKUnknown: 1,
      passHatK: 0,
      unstable: 0,
      plannedRuns: 5,
      executedRuns: 1,
      skippedRuns: 4,
    });
  });

  it("a failed case runs no variants, whatever the cascade", async () => {
    const { env, built } = await evalApp();
    env.mockModel(DeskAgent).thenReturn(answer("I cannot help."));

    const report = await runSuiteOn(built, GatedEvalSuite, { runs: 1, metamorphic: true });

    const checks = report.cases[0]?.runResults[0]?.checks;
    expect(checks?.[1]).toMatchObject({
      check: "metamorphic",
      status: CheckStatus.Skipped,
      skippedBy: "trajectory",
      metrics: { variants: 2, executedVariants: 0, skippedVariants: 2 },
    });
  });

  it("the first variant that fails ends the variants", async () => {
    const { env, built } = await evalApp();
    env.mockModel(DeskAgent).thenReturn(...holds, answer("Looked into it."));

    const report = await runSuiteOn(built, GatedEvalSuite, { runs: 1, metamorphic: true });

    expect(report.cases[0]?.runResults[0]?.checks[1]).toMatchObject({
      check: "metamorphic",
      status: CheckStatus.Failed,
      metrics: { variants: 2, executedVariants: 1, skippedVariants: 1 },
    });
  });

  it("a passing run does not stop the case", async () => {
    const { env, built } = await evalApp();
    env.mockModel(DeskAgent).thenReturn(...holds, ...holds, ...holds);

    const report = await runSuiteOn(built, TwiceEvalSuite, {});

    expect(report.runs).toBe(2);
    expect(report.cases[0]).toMatchObject({
      planned: 2,
      executed: 2,
      passed: 2,
      skipped: 0,
      passAtK: true,
      passHatK: true,
    });
    expect(report.cases[0]).not.toHaveProperty("stopReason");
  });
});

describe("#864: StabilityMeasurement runs everything planned", () => {
  it("k = 3, every run fails: all executed, pass@3 false (known), nothing skipped", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(answer("No."), answer("No."), answer("No."), answer("No."), answer("No."));

    const report = await runSuiteOn(built, GatedEvalSuite, {
      runs: 3,
      mode: EvalRunMode.StabilityMeasurement,
      metamorphic: false,
    });

    expect(report.mode).toBe(EvalRunMode.StabilityMeasurement);
    expect(report.cases[0]).toMatchObject({
      planned: 3,
      executed: 3,
      failed: 3,
      skipped: 0,
      passAtK: false,
      passHatK: false,
    });
    expect(report.summary).toMatchObject({ passAtK: 0, passAtKUnknown: 0, skippedRuns: 0 });
  });

  it("runs 3 by default, and the variants", async () => {
    const { env, built } = await evalApp();
    env
      .mockModel(DeskAgent)
      .thenReturn(...holds, ...holds, ...holds, ...holds, ...holds, ...holds, ...holds, ...holds);

    const report = await runSuiteOn(built, GatedEvalSuite, {
      mode: EvalRunMode.StabilityMeasurement,
    });

    expect(report.runs).toBe(3);
    expect(report.metamorphic).toBe(true);
    expect(report.cases[0]?.executed).toBe(3);
  });

  it("a variant that fails does not end the variants", async () => {
    const { env, built } = await evalApp();
    env.mockModel(DeskAgent).thenReturn(...holds, answer("Looked into it."), ...holds);

    const report = await runSuiteOn(built, GatedEvalSuite, {
      runs: 1,
      mode: EvalRunMode.StabilityMeasurement,
    });

    expect(report.cases[0]?.runResults[0]?.checks[1]).toMatchObject({
      check: "metamorphic",
      status: CheckStatus.Failed,
      metrics: { variants: 2, executedVariants: 2, skippedVariants: 0 },
    });
  });
});

describe("#864: an unknown pass@k is neither passed, failed, improved nor unstable", () => {
  const runOf = (run: number, passed: boolean) => ({
    run,
    threadId: `t${String(run)}`,
    passed,
    checks: [],
    executionUsd: 0 as never,
    judgeUsd: 0 as never,
    totalUsd: 0 as never,
  });

  it("the report of a case says what it knows", () => {
    const known = (name: string, planned: number, passes: readonly boolean[]) =>
      caseReportOf(
        { name, caseHash: name, planned },
        passes.map((passed, index) => runOf(index + 1, passed)),
        passes.length < planned ? EvalStopReason.FastGateFailed : undefined,
      );

    expect(known("a", 5, [false]).passAtK).toBe("unknown");
    expect(known("b", 5, [true, false])).toMatchObject({
      passAtK: true,
      passHatK: false,
      isUnstable: true,
      skipped: 3,
    });
    expect(known("c", 2, [false, false]).passAtK).toBe(false);
    expect(known("d", 2, [true, true])).toMatchObject({ passAtK: true, passHatK: true });
    expect(summaryOf([known("a", 5, [false]), known("c", 2, [false, false])])).toMatchObject({
      passAtK: 0,
      passAtKUnknown: 1,
      skippedRuns: 4,
    });
  });

  it("pass^k: a failure decides it, a budget stop with no failure leaves it unknown", () => {
    const stopped = (planned: number, passes: readonly boolean[], reason: EvalStopReason) =>
      caseReportOf(
        { name: "x", caseHash: "x", planned },
        passes.map((passed, index) => runOf(index + 1, passed)),
        reason,
      );
    // FastGate: the failure decides pass^k, pass@k stays unknown
    expect(stopped(5, [false], EvalStopReason.FastGateFailed)).toMatchObject({
      passAtK: "unknown",
      passHatK: false,
    });
    // the budget ended the case with every executed run passed: no false true, no false false
    expect(stopped(5, [true, true], EvalStopReason.BudgetExceeded)).toMatchObject({
      passAtK: true,
      passHatK: "unknown",
    });
    // the budget ended it before any run
    expect(stopped(5, [], EvalStopReason.BudgetExceeded)).toMatchObject({
      passAtK: "unknown",
      passHatK: "unknown",
      skipped: 5,
    });
    // StabilityMeasurement: every run executed, both known
    expect(
      caseReportOf({ name: "s", caseHash: "s", planned: 2 }, [runOf(1, true), runOf(2, false)]),
    ).toMatchObject({
      passAtK: true,
      passHatK: false,
    });
    expect(summaryOf([stopped(5, [true, true], EvalStopReason.BudgetExceeded)])).toMatchObject({
      passHatK: 0,
      passHatKUnknown: 1,
      passAtK: 1,
    });
  });

  it("a comparison never reads an unknown pass^k as a regression or a pass", () => {
    const base = caseReportOf({ name: "a", caseHash: "h", planned: 2 }, [
      runOf(1, true),
      runOf(2, true),
    ]);
    const truncated = caseReportOf(
      { name: "a", caseHash: "h", planned: 2 },
      [runOf(1, true)],
      EvalStopReason.BudgetExceeded,
    );
    const reportOf = (found: typeof base) =>
      ({ runs: 2, configHash: "c", startedAt: new Date(0), cases: [found] }) as never;
    // a truncated candidate: pass^k unknown, not a regression of a baseline pass^k
    expect(
      compareEvalRuns(reportOf(base), reportOf(truncated), "b.json").cases[0]?.comparison,
    ).toBe(CaseComparison.Unchanged);
    // an unknown baseline never makes a candidate's failure a regression
    const failing = caseReportOf({ name: "a", caseHash: "h", planned: 2 }, [
      runOf(1, false),
      runOf(2, false),
    ]);
    expect(
      compareEvalRuns(reportOf(truncated), reportOf(failing), "b.json").cases[0]?.comparison,
    ).toBe(CaseComparison.Unchanged);
  });

  it("a comparison never reads an unknown pass@k as an improvement", () => {
    const stopped = caseReportOf(
      { name: "a", caseHash: "h", planned: 3 },
      [runOf(1, false)],
      EvalStopReason.FastGateFailed,
    );
    const passing = caseReportOf(
      { name: "a", caseHash: "h", planned: 3 },
      [1, 2, 3].map((run) => runOf(run, true)),
    );
    const failing = caseReportOf(
      { name: "a", caseHash: "h", planned: 3 },
      [1, 2, 3].map((run) => runOf(run, false)),
    );
    const reportOf = (found: typeof stopped) =>
      ({ runs: 3, configHash: "c", startedAt: new Date(0), cases: [found] }) as never;
    const verdictOf = (before: typeof stopped, now: typeof stopped) =>
      compareEvalRuns(reportOf(before), reportOf(now), "b.json").cases[0]?.comparison;

    expect(verdictOf(stopped, passing)).toBe(CaseComparison.Unchanged);
    expect(verdictOf(failing, passing)).toBe(CaseComparison.Improved);
    expect(verdictOf(passing, stopped)).toBe(CaseComparison.Regressed);
    expect(verdictOf(stopped, stopped)).toBe(CaseComparison.Unchanged);
  });
});
