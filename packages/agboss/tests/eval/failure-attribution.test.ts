/** #1449 AC2 — which of the harness and the task moved, per failed case, in a fixed order; an annotation, never a verdict. */
import { describe, expect, it } from "vitest";
import {
  attributeFailure,
  ExpectationChange,
  FailureAttribution,
  type FailureFacts,
  type IntentChange,
} from "../../src/eval/intent/index.js";

const draft = (cohorts: string[], id = "drift-1"): { id: string; intent: IntentChange } => ({
  id: `intent-change:desk/${id}`,
  intent: {
    id,
    workflow: "desk",
    statement: "x",
    scope: { cohorts },
    evidence: [{ mineRunId: "m", clusterId: "c", executionIds: ["e1"], summary: "s" }],
  },
});
const facts = (more: Partial<FailureFacts> = {}): FailureFacts => ({
  manifestChanged: true,
  expectation: ExpectationChange.Unchanged,
  cohorts: ["*", "region:eu"],
  drafts: [],
  ...more,
});

describe("per-case failure attribution", () => {
  it("a judge that is not reliable, then an invalid simulator, come before anything else", () => {
    expect(
      attributeFailure(
        facts({ judgeUnreliable: true, simulatorInvalid: true, manifestChanged: false }),
      ).kind,
    ).toBe(FailureAttribution.JudgeUnreliable);
    expect(attributeFailure(facts({ simulatorInvalid: true, providerDrift: true })).kind).toBe(
      FailureAttribution.SimulatorInvalid,
    );
  });

  it("with the manifest unchanged it is the provider's drift when #866 says so, and nothing is said otherwise", () => {
    expect(attributeFailure(facts({ manifestChanged: false, providerDrift: true }))).toEqual({
      kind: FailureAttribution.ProviderDrift,
    });
    expect(attributeFailure(facts({ manifestChanged: false }))).toEqual({});
    // a draft intent change never turns an unchanged manifest into an intent drift
    expect(attributeFailure(facts({ manifestChanged: false, drafts: [draft(["*"])] }))).toEqual({});
  });

  it("the manifest changed and the expectation did not: RegressionDetected", () => {
    expect(attributeFailure(facts())).toEqual({ kind: FailureAttribution.RegressionDetected });
  });

  it("the expectation was rewritten under an approved intent change: it is judged against the new one", () => {
    expect(
      attributeFailure(facts({ expectation: ExpectationChange.RewrittenUnderIntent })).kind,
    ).toBe(FailureAttribution.AgainstRewrittenExpectation);
  });

  it("the expectation was rewritten and no approved intent change covers it: the failure is not excused, the gate holds the case", () => {
    const found = attributeFailure(
      facts({ expectation: ExpectationChange.RewrittenUnsigned, drafts: [draft(["*"])] }),
    );
    expect(found).toEqual({ kind: FailureAttribution.UnsignedRewrite });
  });

  it("a draft intent change that covers the case's cohort annotates the regression with its evidence; it stays a regression", () => {
    const found = attributeFailure(
      facts({ drafts: [draft(["region:eu"], "b"), draft(["region:us"], "a"), draft(["*"], "c")] }),
    );
    expect(found.kind).toBe(FailureAttribution.RegressionDetected);
    expect(found.intentDriftSuspected?.intentChangeIds).toEqual([
      "intent-change:desk/b",
      "intent-change:desk/c",
    ]);
    expect(found.intentDriftSuspected?.evidence).toHaveLength(2);
  });

  it("a draft that covers another cohort, or an invariant case, annotates nothing", () => {
    expect(attributeFailure(facts({ drafts: [draft(["region:us"])] }))).toEqual({
      kind: FailureAttribution.RegressionDetected,
    });
    expect(
      attributeFailure(facts({ cohorts: ["*", "invariant:true"], drafts: [draft(["*"])] })),
    ).toEqual({ kind: FailureAttribution.RegressionDetected });
  });
});
