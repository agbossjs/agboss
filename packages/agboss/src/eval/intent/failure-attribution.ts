import { intentCovers, type IntentChange, type IntentEvidence } from "./intent-change.js";

/**
 * Why an approved case failed, layered over the run's outcomes (#1449): the report says whether the harness
 * broke or the task moved — and never decides it. The order is fixed: a judge that is not reliable, an invalid
 * simulator, then — when the node's dependency manifest is unchanged — the provider's drift; when it changed, the
 * case's expectation decides. The annotation `intentDriftSuspected` never turns a failure into a pass, never
 * satisfies a gate and is never written into a baseline.
 */
export enum FailureAttribution {
  /** The judge that scored it is not reliable (#871). */
  JudgeUnreliable = "judge-unreliable",
  /** The simulator that drove it is invalid (#1474). */
  SimulatorInvalid = "eval.simulator-invalid",
  /** The manifest of the node is unchanged: what moved is the provider (#866). */
  ProviderDrift = "provider-drift",
  /** The manifest changed and the expectation did not: the change broke behaviour it did not claim to change. */
  RegressionDetected = "RegressionDetected",
  /** The expectation was rewritten under an approved intent change: judged against the new one like any case. */
  AgainstRewrittenExpectation = "against-rewritten-expectation",
  /** The expectation was rewritten and no approved intent change covers it: the gate holds the case as stale. */
  UnsignedRewrite = "unsigned-rewrite",
}

/** What happened to the case's expectation in this change set. */
export enum ExpectationChange {
  Unchanged = "unchanged",
  /** Rewritten, and the signature cites an approved intent change that covers the case. */
  RewrittenUnderIntent = "rewritten-under-intent",
  /** Rewritten and not signed under an intent change. */
  RewrittenUnsigned = "rewritten-unsigned",
}

/** A draft intent change of a workflow, as far as attribution reads it. */
export interface DraftIntent {
  readonly id: string;
  readonly intent: IntentChange;
}

/** What is known of one failed case. */
export interface FailureFacts {
  readonly judgeUnreliable?: boolean;
  readonly simulatorInvalid?: boolean;
  /** The provider-drift findings of #866 say the provider moved (nothing sets it before #866 lands). */
  readonly providerDrift?: boolean;
  /** The node's dependency manifest (#863) changed since the case last held. */
  readonly manifestChanged: boolean;
  readonly expectation: ExpectationChange;
  /** The cohorts the case is in now. */
  readonly cohorts: readonly string[];
  /** The intent changes of the workflow nobody has signed (drafts), proposed by a person or by mine-traces. */
  readonly drafts: readonly DraftIntent[];
}

/** The annotation a regression may carry. */
export interface IntentDriftSuspected {
  readonly intentChangeIds: readonly string[];
  readonly evidence: readonly IntentEvidence[];
}

/** The attribution of one failed case. */
export interface CaseAttribution {
  /** None when the manifest is unchanged and nothing says the provider moved. */
  readonly kind?: FailureAttribution;
  readonly intentDriftSuspected?: IntentDriftSuspected;
}

/** The drafts whose scope covers the case: a cohort of users the proposal speaks for. */
function agreeingDrafts(facts: FailureFacts): readonly DraftIntent[] {
  return facts.drafts.filter((one) => intentCovers(one.intent, facts.cohorts));
}

/** Decides the attribution of one failed `approved` case. */
export function attributeFailure(facts: FailureFacts): CaseAttribution {
  if (facts.judgeUnreliable === true) return { kind: FailureAttribution.JudgeUnreliable };
  if (facts.simulatorInvalid === true) return { kind: FailureAttribution.SimulatorInvalid };
  if (!facts.manifestChanged)
    return facts.providerDrift === true ? { kind: FailureAttribution.ProviderDrift } : {};
  if (facts.expectation === ExpectationChange.RewrittenUnderIntent)
    return { kind: FailureAttribution.AgainstRewrittenExpectation };
  if (facts.expectation === ExpectationChange.RewrittenUnsigned)
    return { kind: FailureAttribution.UnsignedRewrite };
  const drafts = agreeingDrafts(facts);
  if (drafts.length === 0) return { kind: FailureAttribution.RegressionDetected };
  return {
    kind: FailureAttribution.RegressionDetected,
    intentDriftSuspected: {
      intentChangeIds: drafts.map((one) => one.id).sort(),
      evidence: drafts.flatMap((one) => one.intent.evidence ?? []),
    },
  };
}
