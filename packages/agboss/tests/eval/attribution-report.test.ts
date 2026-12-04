/** #1449 — a run artifact carries each failed approved case's attribution and reads it back; one that is no attribution is refused. */
import { describe, expect, it } from "vitest";
import {
  EVAL_RUN_KIND,
  EVAL_RUN_SCHEMA_VERSION,
  EvalCascade,
  EvalRunMode,
  FailureAttribution,
  type EvalRunReport,
} from "../../src/eval/index.js";
import { evalRunReportOf } from "../../src/eval/run/read-report.js";
import { caseReportOf, summaryOf } from "../../src/eval/run/report.js";
import { usd } from "../../src/units/index.js";

const failed = caseReportOf({ name: "refund", caseHash: "h", planned: 1 }, [
  {
    run: 1,
    threadId: "t",
    passed: false,
    checks: [],
    executionUsd: usd(0),
    judgeUsd: usd(0),
    totalUsd: usd(0),
  },
]);

const reportOf = (attribution: unknown): unknown => {
  const cases = [{ ...failed, attribution }];
  return JSON.parse(
    JSON.stringify({
      kind: EVAL_RUN_KIND,
      schemaVersion: EVAL_RUN_SCHEMA_VERSION,
      suite: "refunds-eval-suite",
      application: { name: "desk-application", version: "1.0.0" },
      workflow: { name: "desk-workflow", version: "1.0.0" },
      configHash: "c",
      start: "s",
      runs: 1,
      mode: EvalRunMode.FastGate,
      cascade: EvalCascade.StopAtFirstFailure,
      startedAt: new Date("2026-01-05T09:00:00.000Z"),
      endedAt: new Date("2026-01-05T09:01:00.000Z"),
      cases,
      summary: summaryOf([failed]),
      spend: { executionUsd: usd(0), judgeUsd: usd(0), totalUsd: usd(0) },
    } satisfies Omit<EvalRunReport, "cases"> & { cases: unknown }),
  );
};

describe("the attribution in a run artifact", () => {
  it("is read back with its drift annotation", () => {
    const attribution = {
      kind: FailureAttribution.RegressionDetected,
      intentDriftSuspected: {
        intentChangeIds: ["intent-change:desk/a"],
        evidence: [{ mineRunId: "m", clusterId: "c", executionIds: ["e1"], summary: "s" }],
      },
    };
    const read = evalRunReportOf(reportOf(attribution));
    expect(read.kind).toBe("read");
    expect(read.kind === "read" ? read.report.cases[0]?.attribution : undefined).toEqual(
      attribution,
    );
  });

  it("an attribution of an unknown kind, or a drift with no evidence list, is refused", () => {
    expect(evalRunReportOf(reportOf({ kind: "approved-by-me" })).kind).not.toBe("read");
    expect(
      evalRunReportOf(reportOf({ intentDriftSuspected: { intentChangeIds: [] } })).kind,
    ).not.toBe("read");
  });
});
