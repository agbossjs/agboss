/** #1449 — the attribution of a failed case is a note in a run report: a baseline never keeps it, and a reader of a report accepts it. */
import { describe, expect, it } from "vitest";
import { FailureAttribution, type EvalCaseReport } from "@agboss/core/eval";
import { compactCaseOf } from "../../src/eval/baseline-compact.js";

const failed = (more: Partial<EvalCaseReport> = {}): EvalCaseReport => ({
  name: "refund",
  caseHash: "h",
  planned: 1,
  executed: 1,
  passed: 0,
  failed: 1,
  skipped: 0,
  passAtK: false,
  passHatK: false,
  isUnstable: false,
  runResults: [],
  ...more,
});

describe("#1449: attribution never enters a baseline", () => {
  it("a case with an attribution and a case without one are kept alike, intentDriftSuspected and all", () => {
    const attributed = failed({
      attribution: {
        kind: FailureAttribution.RegressionDetected,
        intentDriftSuspected: {
          intentChangeIds: ["intent-change:desk/a"],
          evidence: [{ mineRunId: "m", clusterId: "c", executionIds: ["e1"], summary: "s" }],
        },
      },
    });
    const kept = compactCaseOf(attributed);
    expect(kept).toEqual(compactCaseOf(failed()));
    expect(JSON.stringify(kept)).not.toMatch(/attribution|intentDrift|RegressionDetected/u);
  });
});
