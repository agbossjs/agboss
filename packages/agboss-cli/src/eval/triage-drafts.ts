import {
  type IntentChange,
  type IntentEvidence,
  type TriageCluster,
  type TriagePlan,
} from "@agboss/core/internal";
import type { ClusterDecision } from "./triage-answers.js";

/** The intent changes the answers draft (#1558): a draft completed, or a new file named after its cohorts and the day. */

/** An intent change file already in the project, by its item id. */
export interface ExistingIntent {
  readonly intent: IntentChange;
  /** Nobody signed it: a draft that completing may rewrite. */
  readonly isDraft: boolean;
}

/** A group of clusters that drafts one intent change. */
export interface Candidate {
  readonly workflow: string;
  readonly cohorts: readonly string[];
  readonly statement: string;
  readonly clusters: TriageCluster[];
}

/** The cohorts as a file name: lower case, one hyphen between words, no more than 36 characters, none at the ends. */
const slugOf = (cohorts: readonly string[]): string =>
  cohorts
    .join("-")
    .toLowerCase()
    .replace(/\*/gu, "all")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 36)
    .replace(/-$/gu, "");

export const itemOf = (workflow: string, id: string): string => `intent-change:${workflow}/${id}`;

/** What names a triage's evidence of one cluster of one run. */
const triageKeyOf = (runId: string, clusterId: string): string => `${runId}|${clusterId}`;

/** Whether a piece of evidence is a triage's answer for one of these keys; mining evidence never is. */
const isTriageOf = (evidence: IntentEvidence, keys: ReadonlySet<string>): boolean =>
  evidence.kind === "eval-triage" && keys.has(triageKeyOf(evidence.runId, evidence.clusterId));

/** The draft this candidate completes — the first, by item id, that this run wrote for one of its clusters or that its cases agree with — and not one already taken. */
function completedBy(
  candidate: Candidate,
  existing: ReadonlyMap<string, ExistingIntent>,
  used: ReadonlySet<string>,
  runId: string,
): readonly [string, IntentChange] | undefined {
  const keys = new Set(candidate.clusters.map((one) => triageKeyOf(runId, one.clusterId)));
  const ours = [...existing]
    .filter(([, one]) => one.intent.evidence?.some((item) => isTriageOf(item, keys)) === true)
    .map(([itemId]) => itemId);
  const agreeing = candidate.clusters.flatMap((one) =>
    one.agreeingDrafts.map((draft) => draft.itemId),
  );
  for (const itemId of [...ours, ...agreeing].sort()) {
    const found = existing.get(itemId);
    if (found?.isDraft === true && !used.has(itemId)) return [itemId, found.intent];
  }
  return undefined;
}

const evidenceOf = (plan: TriagePlan, candidate: Candidate): readonly IntentEvidence[] =>
  candidate.clusters.map((cluster) => ({
    kind: "eval-triage",
    runId: plan.runId,
    clusterId: cluster.clusterId,
    caseIds: cluster.caseIds,
    answers: { ruleChanged: "yes", cohorts: candidate.cohorts, newBehaviourWanted: "yes" },
    summary: `${String(cluster.caseIds.length)} approved case(s) of ${plan.suite} sorted by a person as an intended change (eval triage)`,
  }));

/**
 * A new id: the cohorts and the day (`base`), then `base-2`, `base-3`…, never taken twice. A recursion, never a loop: a
 * `taken` that is always true never ends a synchronous loop, while the call stack ends a recursion with a `RangeError`.
 */
function freshId(base: string, taken: (id: string) => boolean, n = 1): string {
  const id = n === 1 ? base : `${base}-${String(n)}`;
  return taken(id) ? freshId(base, taken, n + 1) : id;
}

/** What a draft is made from. */
export interface TriageDraftInput {
  readonly plan: TriagePlan;
  readonly today: string;
  readonly existing: ReadonlyMap<string, ExistingIntent>;
  readonly scopeNodes: readonly string[];
  /** `--cohort-wide` (#1589): the draft covers every case of its cohorts and nodes, not only the answered clusters' cases. */
  readonly cohortWide?: boolean;
}

/** The cases the answered clusters name, sorted: the exact cases a drafted intent change covers unless it is cohort-wide. */
export const casesOf = (candidate: Candidate): readonly string[] =>
  [...new Set(candidate.clusters.flatMap((one) => one.caseIds))].sort();

/** The nodes a draft names: the one a suite of one node ran, which is every cluster's node there; none for a suite of a workflow, whose cases run many (#1589). */
export const nodesOf = (input: TriageDraftInput): readonly string[] =>
  [...new Set(input.scopeNodes)].sort();

/** The scope a draft has: its cohorts, and the nodes and cases it is narrowed to, when any (#1589). */
const scopeOf = (
  cohorts: readonly string[],
  nodes: readonly string[],
  cases: readonly string[],
): IntentChange["scope"] => ({
  cohorts,
  ...(nodes.length === 0 ? {} : { nodes }),
  ...(cases.length === 0 ? {} : { cases }),
});

/** The intent change a candidate drafts: a draft completed, or a new file. */
export function draftOf(
  input: TriageDraftInput,
  candidate: Candidate,
  used: Set<string>,
): { readonly intent: IntentChange; readonly completes?: string } {
  const evidence = evidenceOf(input.plan, candidate);
  const cases = input.cohortWide === true ? [] : casesOf(candidate);
  const nodes = nodesOf(input);
  const completing = completedBy(candidate, input.existing, used, input.plan.runId);
  if (completing !== undefined) {
    const [completes, base] = completing;
    const answered = new Set(
      candidate.clusters.map((one) => triageKeyOf(input.plan.runId, one.clusterId)),
    );
    const kept = (base.evidence ?? []).filter((one) => !isTriageOf(one, answered));
    used.add(completes);
    return {
      completes,
      intent: {
        ...base,
        statement: candidate.statement,
        scope: scopeOf(candidate.cohorts, base.scope.nodes ?? nodes, cases),
        evidence: [...kept, ...evidence],
      },
    };
  }
  const id = freshId(`${slugOf(candidate.cohorts)}-${input.today}`, (one) => {
    const item = itemOf(candidate.workflow, one);
    return input.existing.has(item) || used.has(item);
  });
  used.add(itemOf(candidate.workflow, id));
  return {
    intent: {
      id,
      workflow: candidate.workflow,
      statement: candidate.statement,
      scope: scopeOf(candidate.cohorts, nodes, cases),
      evidence,
    },
  };
}

/** Groups the answered clusters that name one (workflow, cohorts, statement). */
export function candidatesOf(
  plan: TriagePlan,
  decisions: ReadonlyMap<string, ClusterDecision>,
): readonly Candidate[] {
  const groups = new Map<string, Candidate>();
  for (const cluster of plan.clusters) {
    const decision = decisions.get(cluster.clusterId);
    if (decision?.kind !== "intent-change") continue;
    const key = JSON.stringify([cluster.workflow, decision.cohorts, decision.statement]);
    const known = groups.get(key);
    if (known === undefined)
      groups.set(key, {
        workflow: cluster.workflow,
        cohorts: decision.cohorts,
        statement: decision.statement,
        clusters: [cluster],
      });
    else known.clusters.push(cluster);
  }
  return [...groups.values()];
}
