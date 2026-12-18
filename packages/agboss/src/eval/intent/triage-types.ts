/**
 * The shapes `agboss eval triage` (#1558) hands a coding agent and takes back: a `TriagePlan` of closed-choice
 * questions about failed approved cases, a person's `TriageAnswers`, and the `TriageResult` that sorts every case
 * into a bucket. They are structure only — ids, check names, route and tool names, cohort tags — and the free text
 * of a run is shown only when the person asked for it (#1030), each piece marked untrusted.
 */

/** What every plan says it is. */
export const TRIAGE_PLAN_KIND = "agboss.eval-triage-plan";

/** What every result says it is. */
export const TRIAGE_RESULT_KIND = "agboss.eval-triage-result";

/** Where a failed case ends: a code fix, a candidate intent change a person signs, a signature of its own, or nothing decided. */
export enum TriageBucket {
  Regression = "regression",
  IntentChangeCandidate = "intent-change-candidate",
  Structural = "structural",
  Undecided = "undecided",
}

/** Why a case is in `regression` without a question, or after an answer. */
export enum TriageRegressionReason {
  /** It guards an invariant: no evaluation outcome relaxes it. */
  Invariant = "invariant",
  /** The person said no business rule moved. */
  NoRuleChanged = "no-rule-changed",
  /** The rule moved, and the candidate's new outcome is not what the person wants. */
  NewBehaviourNotWanted = "new-behaviour-not-wanted",
}

/** A closed answer. */
export type TriageChoice = "yes" | "no" | "not-sure";

/** The key of each question. */
export type TriageQuestionKey = "ruleChanged" | "cohorts" | "newBehaviourWanted";

/** One option of a closed question. */
export interface TriageOption {
  readonly value: string;
  readonly label: string;
}

/** One closed-choice question; `askedWhen` names the answer of an earlier question that opens it. */
export interface TriageQuestion {
  readonly key: TriageQuestionKey;
  readonly text: string;
  readonly options: readonly TriageOption[];
  readonly multiple: boolean;
  readonly askedWhen?: { readonly key: "ruleChanged"; readonly equals: "yes" };
}

/** Free text of a run, shown only under `--show-text`: marked untrusted, with where it came from (#1030). */
export interface TriageUntrustedText {
  readonly untrusted: true;
  readonly origin: "eval-output";
  readonly excerpts: readonly string[];
}

/** What a cluster's failing cases have in common, as structure: never a value an input or an output held. */
export interface TriageDiff {
  readonly untrusted: false;
  readonly failedChecks: readonly string[];
  readonly expected: {
    readonly requiredTools: readonly string[];
    readonly forbiddenTools: readonly string[];
    readonly invariantTools: readonly string[];
    readonly checks: readonly string[];
  };
  readonly observed: {
    readonly status?: string;
    readonly finish?: string;
    readonly route: readonly string[];
    readonly tools: readonly string[];
  };
  /** The semantic parts of the case that moved since it was signed; none known when an earlier approval recorded no parts. */
  readonly moved?: readonly string[];
  readonly text?: TriageUntrustedText;
}

/** An unsigned intent change that agrees with a cluster's cohorts, and the evidence it carries. */
export interface TriageAgreeingDraft {
  readonly itemId: string;
  readonly evidenceSummaries: readonly string[];
}

/** The failed approved cases that share a cause: one set of questions for all of them. */
export interface TriageCluster {
  readonly clusterId: string;
  readonly workflow: string;
  readonly node: string;
  readonly baseCohorts: readonly string[];
  readonly failedChecks: readonly string[];
  readonly caseIds: readonly string[];
  readonly agreeingDrafts: readonly TriageAgreeingDraft[];
  readonly diff: TriageDiff;
  readonly questions: readonly TriageQuestion[];
}

/** A case a precheck sorted without a question. */
export interface TriagePrechecked {
  readonly caseId: string;
  readonly nextStep: string;
}

/** A case locked into `regression` without a question: it guards an invariant. */
export interface TriageLocked {
  readonly caseId: string;
  readonly reason: TriageRegressionReason.Invariant;
}

/** A case sorted `structural` without a question, and the signature a person gives it. */
export interface TriageStructural {
  readonly caseId: string;
  readonly nextStep: string;
}

/** What `agboss eval triage` asks of a run: the cases sorted at $0, and the clusters left to a person. */
export interface TriagePlan {
  readonly kind: typeof TRIAGE_PLAN_KIND;
  /** Binds answers to exactly this plan: any change of the run, the cases or the drafts makes it another. */
  readonly planHash: string;
  readonly runId: string;
  readonly suite: string;
  readonly workflow: string;
  /** The clusters that are asked about one case at a time (`--per-case`, or answered `split`). */
  readonly splitClusters: readonly string[];
  readonly perCase: boolean;
  readonly prechecked: {
    readonly judgeUnreliable: readonly TriagePrechecked[];
    readonly simulatorInvalid: readonly TriagePrechecked[];
    readonly driftOrInconclusive: readonly TriagePrechecked[];
  };
  readonly buckets: {
    readonly regression: readonly TriageLocked[];
    readonly structural: readonly TriageStructural[];
  };
  readonly clusters: readonly TriageCluster[];
}

/** A person's answers to one cluster. */
export type TriageClusterAnswer =
  | { readonly clusterId: string; readonly decision: "split" }
  | {
      readonly clusterId: string;
      readonly ruleChanged: TriageChoice;
      readonly cohorts?: readonly string[];
      readonly newBehaviourWanted?: TriageChoice;
      /** What changes, in plain words: the person's, never invented. Required for an intent change. */
      readonly statement?: string;
    };

/** The file an agent writes from a person's answers. */
export interface TriageAnswers {
  readonly planHash: string;
  /** The clusters the plan was split into, copied from it. */
  readonly splitClusters?: readonly string[];
  readonly clusters: readonly TriageClusterAnswer[];
}

/** A case and why it is where it is. */
export interface TriageSorted {
  readonly caseId: string;
  readonly reason?: string;
}

/** The intent change a group of answered clusters drafts. */
export interface TriageIntentDraft {
  /** The item id: `intent-change:<workflow>/<id>`. */
  readonly itemId: string;
  readonly workflow: string;
  readonly id: string;
  readonly path: string;
  readonly statement: string;
  readonly cohorts: readonly string[];
  /** The nodes the draft covers (#1589); none means every node. */
  readonly nodes?: readonly string[];
  /** The exact cases the draft covers (#1589); none means every case of its cohorts (`--cohort-wide`). */
  readonly cases?: readonly string[];
  readonly caseIds: readonly string[];
  readonly clusterIds: readonly string[];
  /** A draft of `mine-traces` this completes, else none. */
  readonly completes?: string;
  readonly written: boolean;
}

/** Where every case ended, the intent changes drafted, and what a person types next. */
export interface TriageResult {
  readonly kind: typeof TRIAGE_RESULT_KIND;
  readonly planHash: string;
  readonly runId: string;
  readonly suite: string;
  readonly buckets: {
    readonly regression: readonly TriageSorted[];
    readonly intentChangeCandidate: readonly TriageSorted[];
    readonly structural: readonly TriageSorted[];
    readonly undecided: readonly TriageSorted[];
  };
  readonly prechecked: TriagePlan["prechecked"];
  readonly intentDrafts: readonly TriageIntentDraft[];
  /** The commands a person runs to sign: the agent never does. */
  readonly commands: readonly string[];
  /** Clusters answered `split`: their cases wait for the follow-up plan. */
  readonly followUp?: TriagePlan;
}
