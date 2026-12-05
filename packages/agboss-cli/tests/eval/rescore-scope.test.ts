/**
 * #871 (decision 96): what a rescore may be asked of — the judges that changed since the baseline was measured, on the run
 * it was measured on; anything else that moved, a run of another configuration or case, or a baseline that is not there is
 * refused in words that say what to do.
 */
import {
  EvalRunMode,
  EvalCascade,
  EVAL_RUN_KIND,
  EVAL_RUN_SCHEMA_VERSION,
  type EvalCaseReport,
  type EvalRunReport,
} from "@agboss/core/eval";
import { BoundMismatch, summaryOf } from "@agboss/core/internal";
import { usd } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import type { AffectedReason, BaselineStanding } from "../../src/eval/affected.js";
import { CliError } from "../../src/cli/errors.js";
import { judgesToRescore } from "../../src/eval/rescore-scope.js";
import { caseOf, sectionOf } from "./baseline-fixtures.js";

const reportOf = (
  over: { configHash?: string; hashes?: Record<string, string> } = {},
): EvalRunReport => {
  const cases = ["a", "b"].map(
    (name) =>
      ({
        name,
        caseHash: over.hashes?.[name] ?? `hash-${name}`,
        planned: 1,
        executed: 0,
        passed: 0,
        failed: 0,
        skipped: 1,
        passAtK: "unknown",
        passHatK: "unknown",
        isUnstable: false,
        runResults: [],
      }) satisfies EvalCaseReport,
  );
  return {
    kind: EVAL_RUN_KIND,
    schemaVersion: EVAL_RUN_SCHEMA_VERSION,
    suite: "desk-eval-suite",
    application: { name: "desk", version: "1.0.0" },
    workflow: { name: "desk-workflow", version: "1.0.0" },
    configHash: over.configHash ?? "config-1",
    start: "desk-workflow-start",
    runs: 1,
    mode: EvalRunMode.StabilityMeasurement,
    cascade: EvalCascade.RunAll,
    startedAt: new Date("2026-01-01T00:00:00Z"),
    endedAt: new Date("2026-01-01T00:01:00Z"),
    cases,
    summary: summaryOf(cases),
    spend: { executionUsd: usd(0), judgeUsd: usd(0), totalUsd: usd(0) },
  };
};

const found: BaselineStanding = {
  kind: "found",
  section: sectionOf([caseOf("a"), caseOf("b")]),
};
const judgeChanged = (name: string): AffectedReason => ({
  code: "surface-changed",
  itemId: `judge:${name}`,
  change: BoundMismatch.Changed,
});

const refusal = (run: () => unknown): CliError => {
  try {
    run();
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error("not refused");
};

describe("judgesToRescore", () => {
  it("is the judges that changed, by name, with a rescore that waits allowed beside them", () => {
    expect(judgesToRescore(reportOf(), found, [judgeChanged("one"), judgeChanged("two")])).toEqual(
      new Set(["one", "two"]),
    );
    expect(
      judgesToRescore(reportOf(), found, [{ code: "pending-rescore" }, judgeChanged("one")]),
    ).toEqual(new Set(["one"]));
  });

  it("refuses a baseline that is not there or does not read, with exit 8", () => {
    expect(
      refusal(() => judgesToRescore(reportOf(), { kind: "none", tier: "full" }, [])),
    ).toMatchObject({
      kind: "eval-blocked",
      code: "eval.rescore-no-baseline",
    });
    expect(
      refusal(() => judgesToRescore(reportOf(), { kind: "unreadable", message: "not JSON" }, [])),
    ).toMatchObject({
      code: "eval.rescore-no-baseline",
    });
  });

  it("refuses a run of another configuration, or one whose case is not the one the baseline measured", () => {
    expect(
      refusal(() =>
        judgesToRescore(reportOf({ configHash: "config-2" }), found, [judgeChanged("one")]),
      ),
    ).toMatchObject({
      kind: "eval-blocked",
      code: "eval.rescore-stale",
    });
    const moved = refusal(() =>
      judgesToRescore(reportOf({ hashes: { b: "other" } }), found, [judgeChanged("one")]),
    );
    expect(moved.code).toBe("eval.rescore-stale");
    expect(moved.message).toContain("b");
    const unknown = refusal(() =>
      judgesToRescore(reportOf(), { kind: "found", section: sectionOf([caseOf("a")]) }, [
        judgeChanged("one"),
      ]),
    );
    expect(unknown.code).toBe("eval.rescore-stale");
  });

  it("refuses when more than the judges changed: a case, the suite's policy, the runtime", () => {
    for (const other of [
      { code: "surface-changed", itemId: "case:desk-eval-suite/a", change: BoundMismatch.Changed },
      {
        code: "surface-changed",
        itemId: "suite-policy:desk-eval-suite",
        change: BoundMismatch.Changed,
      },
      { code: "runtime-changed", part: "lockfileDigest", recorded: "a", current: "b" },
    ] satisfies AffectedReason[]) {
      const error = refusal(() => judgesToRescore(reportOf(), found, [judgeChanged("one"), other]));
      expect(error).toMatchObject({ kind: "eval-blocked", code: "eval.rescore-stale" });
      expect(error.message).toContain("more than the judges changed");
    }
  });

  it("has nothing to do when no judge changed: a usage error, not a failure of a measurement", () => {
    expect(refusal(() => judgesToRescore(reportOf(), found, []))).toMatchObject({
      kind: "usage",
      code: "eval.rescore-nothing",
    });
    expect(
      refusal(() => judgesToRescore(reportOf(), found, [{ code: "pending-rescore" }])).code,
    ).toBe("eval.rescore-nothing");
  });
});

describe("judgesToRescore: the target of a node suite (decision 145)", () => {
  const targetChanged: AffectedReason = {
    code: "runtime-changed",
    part: "targetDigest",
    recorded: "t1",
    current: "t2",
  };

  it("rescores a judge change that left the target's digest as it was: the reasons hold the judge alone", () => {
    expect([...judgesToRescore(reportOf(), found, [judgeChanged("tone")])]).toEqual(["tone"]);
  });

  it("refuses a change of the target, with it or without a judge change: the run is of agents that are not these", () => {
    for (const reasons of [[targetChanged], [judgeChanged("tone"), targetChanged]]) {
      const refused = refusal(() => judgesToRescore(reportOf(), found, reasons));

      expect(refused.code).toBe("eval.rescore-stale");
      expect(refused.message).toContain("more than the judges changed — targetDigest changed");
    }
  });

  it("refuses a target that cannot be pinned: nothing proves the agents are the ones measured", () => {
    const refused = refusal(() =>
      judgesToRescore(reportOf(), found, [
        judgeChanged("tone"),
        { code: "target-unpinned", parts: ["rag:Kb"] },
      ]),
    );

    expect(refused.message).toContain("the target of the suite cannot be pinned (rag:Kb)");
  });
});
