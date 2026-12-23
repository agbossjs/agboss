/** #1449 AC2 — which of the harness and the task moved, per failed case, in a fixed order; an annotation, never a verdict. */
import { describe, expect, it } from "vitest";
import { DriftClassification } from "../../src/eval/drift/index.js";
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
    expect(
      attributeFailure(
        facts({ simulatorInvalid: true, drift: DriftClassification.SuspectedProviderDrift }),
      ).kind,
    ).toBe(FailureAttribution.SimulatorInvalid);
  });

  it("with the manifest unchanged only what the drift classifier said is told: a suspicion, an open question, a regression; nothing without it (#866)", () => {
    const unchanged = (drift?: DriftClassification): ReturnType<typeof attributeFailure> =>
      attributeFailure(facts({ manifestChanged: false, drift }));
    expect(unchanged(DriftClassification.SuspectedProviderDrift)).toEqual({
      kind: FailureAttribution.SuspectedProviderDrift,
    });
    expect(unchanged(DriftClassification.Inconclusive)).toEqual({
      kind: FailureAttribution.Inconclusive,
    });
    expect(unchanged(DriftClassification.RegressionDetected)).toEqual({
      kind: FailureAttribution.RegressionDetected,
    });
    expect(unchanged()).toEqual({});
    // a draft intent change never turns an unchanged manifest into an intent drift
    expect(attributeFailure(facts({ manifestChanged: false, drafts: [draft(["*"])] }))).toEqual({});
  });

  it("a judge that is not reliable still comes before a suspected drift, and a changed manifest ignores the classifier", () => {
    expect(
      attributeFailure(
        facts({
          judgeUnreliable: true,
          manifestChanged: false,
          drift: DriftClassification.SuspectedProviderDrift,
        }),
      ).kind,
    ).toBe(FailureAttribution.JudgeUnreliable);
    expect(
      attributeFailure(facts({ drift: DriftClassification.SuspectedProviderDrift })).kind,
    ).toBe(FailureAttribution.RegressionDetected);
  });

  it("the names of the attributions are the contract of the report", () => {
    expect(FailureAttribution.SuspectedProviderDrift).toBe("suspected-provider-drift");
    expect(FailureAttribution.Inconclusive).toBe("inconclusive");
    expect(DriftClassification.SuspectedProviderDrift).toBe("suspected-provider-drift");
    expect(DriftClassification.Inconclusive).toBe("inconclusive");
    expect(DriftClassification.RegressionDetected).toBe("RegressionDetected");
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

describe("a draft speaks only for the nodes and the cases it names (#1589)", () => {
  const scoped = (scope: Partial<IntentChange["scope"]>): { id: string; intent: IntentChange } => {
    const base = draft(["*"]);
    return { ...base, intent: { ...base.intent, scope: { cohorts: ["*"], ...scope } } };
  };
  const suspected = (more: Partial<FailureFacts>): readonly string[] =>
    attributeFailure(facts(more)).intentDriftSuspected?.intentChangeIds ?? [];

  it("excludes a draft whose nodes do not include the case's, or whose nodes cannot be known", () => {
    const node = scoped({ nodes: ["node-a"] });
    expect(suspected({ drafts: [node], nodes: ["node-a"], itemId: "case:s/c" })).toHaveLength(1);
    expect(suspected({ drafts: [node], nodes: ["node-b"], itemId: "case:s/c" })).toEqual([]);
    expect(suspected({ drafts: [node], itemId: "case:s/c" })).toEqual([]);
  });

  it("excludes a draft whose cases do not name the case", () => {
    const named = scoped({ cases: ["s/c"] });
    expect(suspected({ drafts: [named], itemId: "case:s/c" })).toHaveLength(1);
    expect(suspected({ drafts: [named], itemId: "case:s/other" })).toEqual([]);
    expect(suspected({ drafts: [named] })).toEqual([]);
  });
});
