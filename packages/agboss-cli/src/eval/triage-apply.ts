import {
  intentPathOf,
  intentTextOf,
  parseIntentChange,
  TRIAGE_RESULT_KIND,
  TriageRegressionReason,
  type TriageIntentDraft,
  type TriagePlan,
  type TriageResult,
  type TriageSorted,
} from "@agboss/core/internal";
import { blank, commandLineOf } from "../cli/command-line.js";
import { usageError } from "../cli/errors.js";
import { decisionsOf, type ClusterDecision } from "./triage-answers.js";
import { candidatesOf, draftOf, itemOf, type ExistingIntent } from "./triage-drafts.js";

export type { ExistingIntent } from "./triage-drafts.js";

/**
 * A plan and a person's answers become buckets and drafts (#1558): `regression`, `intent-change-candidate`,
 * `structural` and `undecided` — a "not sure" is never a candidate — and one unsigned `.intent.yaml` per
 * (workflow, cohorts, statement), the answers kept as `eval-triage` evidence. Nothing here signs: it prints the
 * commands a person types, and the ledger is never read.
 */

export interface TriageApplyInput {
  readonly plan: TriagePlan;
  readonly answers: unknown;
  /** The day the new files are named after, `YYYY-MM-DD`. */
  readonly today: string;
  readonly existing: ReadonlyMap<string, ExistingIntent>;
  /** The node a suite of one node ran: an intent change then names it. */
  readonly scopeNodes: readonly string[];
  /** `--cohort-wide` (#1589): no `scope.cases`. */
  readonly cohortWide?: boolean;
}

/** A file the answers write. */
export interface TriageWrite {
  readonly path: string;
  readonly text: string;
}

export interface TriageApplied {
  readonly result: Omit<TriageResult, "followUp">;
  readonly writes: readonly TriageWrite[];
  /** The clusters answered `split`: the follow-up plan asks them one case at a time. */
  readonly splits: readonly string[];
}

const sortedIds = (ids: readonly string[]): string[] => [...ids].sort();

const YOUR_KEY = ["key", blank("<your key>")] as const;

/** The commands that sign what the answers drafted, for a person: the intent change first, then the cases under it. */
function commandsOf(drafts: readonly TriageIntentDraft[]): readonly string[] {
  return drafts
    .filter((one) => one.written)
    .flatMap((one) => [
      commandLineOf("eval approve", [YOUR_KEY, ["item", one.itemId]]),
      commandLineOf("eval approve", [
        YOUR_KEY,
        ["item", one.caseIds.join(",")],
        ["intent", `${one.workflow}/${one.id}`],
      ]),
    ]);
}

/** The outcome of one case: what the answers made of it. */
function sortedOf(
  plan: TriagePlan,
  decisions: ReadonlyMap<string, ClusterDecision>,
): Pick<TriageResult["buckets"], "regression" | "undecided"> & {
  readonly candidate: readonly TriageSorted[];
} {
  const regression: TriageSorted[] = plan.buckets.regression.map((one) => ({
    caseId: one.caseId,
    reason: one.reason,
  }));
  const undecided: TriageSorted[] = [];
  const candidate: TriageSorted[] = [];
  for (const cluster of plan.clusters) {
    const decision = decisions.get(cluster.clusterId);
    for (const caseId of cluster.caseIds) {
      if (decision?.kind === "regression")
        regression.push({
          caseId,
          reason:
            decision.why === "no-rule-changed"
              ? TriageRegressionReason.NoRuleChanged
              : TriageRegressionReason.NewBehaviourNotWanted,
        });
      else if (decision?.kind === "intent-change") candidate.push({ caseId });
      else
        undecided.push({
          caseId,
          reason:
            decision === undefined
              ? "no-answer"
              : decision.kind === "split"
                ? "split-awaits-follow-up"
                : decision.why,
        });
    }
  }
  const byCase = (left: TriageSorted, right: TriageSorted): number =>
    left.caseId.localeCompare(right.caseId);
  return {
    regression: regression.sort(byCase),
    undecided: undecided.sort(byCase),
    candidate: candidate.sort(byCase),
  };
}

/** Sorts every case by the answers and drafts the intent changes; `--write-intents` decides whether the files are written. */
/** The files and the draft records the answers make; a draft that would not read is refused with the reason. */
function draftsOf(
  input: TriageApplyInput,
  decisions: ReadonlyMap<string, ClusterDecision>,
  write: boolean,
): { readonly drafts: readonly TriageIntentDraft[]; readonly writes: readonly TriageWrite[] } {
  const used = new Set<string>();
  const drafts: TriageIntentDraft[] = [];
  const writes: TriageWrite[] = [];
  for (const candidate of candidatesOf(input.plan, decisions)) {
    const { intent, completes } = draftOf(input, candidate, used);
    const text = intentTextOf(intent);
    const parsed = parseIntentChange(text, { workflow: intent.workflow, id: intent.id });
    if (!parsed.ok)
      throw usageError(
        "eval triage",
        "usage.option-value",
        `--answers: the intent change for ${candidate.cohorts.join(", ")} would not read: ${parsed.reason}`,
      );
    const path = intentPathOf(intent);
    if (write) writes.push({ path, text });
    drafts.push({
      itemId: itemOf(intent.workflow, intent.id),
      workflow: intent.workflow,
      id: intent.id,
      path,
      statement: intent.statement,
      cohorts: candidate.cohorts,
      ...(intent.scope.nodes === undefined ? {} : { nodes: intent.scope.nodes }),
      ...(intent.scope.cases === undefined ? {} : { cases: intent.scope.cases }),
      caseIds: sortedIds(candidate.clusters.flatMap((one) => one.caseIds)),
      clusterIds: sortedIds(candidate.clusters.map((one) => one.clusterId)),
      ...(completes === undefined ? {} : { completes }),
      written: write,
    });
  }
  return { drafts, writes };
}

/** Sorts every case by the answers and drafts the intent changes; `--write-intents` decides whether the files are written. */
export function applyAnswers(input: TriageApplyInput, write: boolean): TriageApplied {
  const { plan } = input;
  const decisions = decisionsOf(plan, input.answers);
  const { drafts, writes } = draftsOf(input, decisions, write);
  const sorted = sortedOf(plan, decisions);
  return {
    writes,
    splits: [...decisions]
      .filter(([, one]) => one.kind === "split")
      .map(([id]) => id)
      .sort(),
    result: {
      kind: TRIAGE_RESULT_KIND,
      planHash: plan.planHash,
      runId: plan.runId,
      suite: plan.suite,
      buckets: {
        regression: sorted.regression,
        intentChangeCandidate: sorted.candidate,
        structural: plan.buckets.structural.map((one) => ({ caseId: one.caseId })),
        undecided: sorted.undecided,
      },
      prechecked: plan.prechecked,
      intentDrafts: drafts,
      commands: [...commandsOf(drafts), ...plan.buckets.structural.map((one) => one.nextStep)],
    },
  };
}
