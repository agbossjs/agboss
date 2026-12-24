import type { FailureAttribution } from "@agboss/core/internal";

/**
 * What `gate run` keeps of its stages for the verdict summary (#1629): identifiers, codes, enum values and numbers only —
 * never a check's `reason`, a run's error message, a case's input or expectation, a judge's prose, an evidence summary or
 * a hidden case's id. Each field below is drawn from names the project chose or codes AGBoss owns.
 */

/** One problem of the language, compatibility or gate stage: where, which rule, and — for a ledger rule — which item. */
export interface GateProblemSummary {
  readonly file: string;
  readonly code: string;
  /** Only for the ledger and intent rules, whose messages hold item ids; never read out of any other message. */
  readonly itemId?: string;
  /** The intent change a ledger rule names (`intent-change:<workflow>/<id>`), when its message does. */
  readonly intentId?: string;
}

/** One failed case of a suite, as the summary tells it. */
export interface GateFailedCaseVerdict {
  readonly suite: string;
  readonly workflow: string;
  readonly caseName: string;
  /** `case:<suite>/<case>`. */
  readonly itemId: string;
  readonly cohorts: readonly string[];
  readonly isInvariant: boolean;
  /** Check names and `error:<code>` of the runs that failed: never a check's reason nor a run's error message. */
  readonly failedChecks: readonly string[];
  /** The first failed judge check, when the judge is what is not reliable. */
  readonly unreliableJudge?: string;
  readonly attribution?: FailureAttribution;
  /** Whether a draft intent change may cover the case (`intentDriftSuspected`). */
  readonly isIntentDriftSuspected: boolean;
  /** The draft intent changes' ids only, never their evidence. */
  readonly suspectedDraftIds?: readonly string[];
  readonly nextCommand: string;
}

/** One suite's run: its totals and its failed cases. */
export interface GateSuiteEvalVerdict {
  readonly suite: string;
  readonly workflow: string;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly failedCases: readonly GateFailedCaseVerdict[];
  readonly spentUsd: number;
}

/** The hidden set's refusal or gap: the suite and the rates, never a hidden case. */
export interface GateHoldoutFinding {
  readonly code: string;
  readonly suite?: string;
  readonly gap?: number;
  readonly holdoutMaxGap?: number;
}
