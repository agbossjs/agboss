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

const slugOf = (cohorts: readonly string[]): string => {
  const slug = cohorts
    .join("-")
    .toLowerCase()
    .replace(/\*/gu, "all")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 36)
    .replace(/-$/gu, "");
  return slug === "" ? "all" : slug;
};

export const itemOf = (workflow: string, id: string): string => `intent-change:${workflow}/${id}`;

/** The draft this candidate completes: the first unsigned one a cluster's cases agree with. */
function completedBy(
  candidate: Candidate,
  existing: ReadonlyMap<string, ExistingIntent>,
  used: ReadonlySet<string>,
  runId: string,
): string | undefined {
  const clusterIds = new Set(candidate.clusters.map((one) => one.clusterId));
  // a draft this run already wrote for one of these clusters is completed again, never written twice
  const ours = [...existing]
    .filter(([, one]) =>
      (one.intent.evidence ?? []).some(
        (item) =>
          item.kind === "eval-triage" && item.runId === runId && clusterIds.has(item.clusterId),
      ),
    )
    .map(([itemId]) => itemId);
  return [
    ...ours,
    ...candidate.clusters.flatMap((one) => one.agreeingDrafts.map((draft) => draft.itemId)),
  ]
    .sort()
    .find((itemId) => existing.get(itemId)?.isDraft === true && !used.has(itemId));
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

/** A new id: the cohorts and the day, never taken twice. */
function freshId(candidate: Candidate, today: string, taken: (id: string) => boolean): string {
  const base = `${slugOf(candidate.cohorts)}-${today}`;
  for (let n = 1; ; n += 1) {
    const id = n === 1 ? base : `${base}-${String(n)}`;
    if (!taken(id)) return id;
  }
}

/** The intent change a candidate drafts: a draft completed, or a new file. */
/** What a draft is made from. */
export interface TriageDraftInput {
  readonly plan: TriagePlan;
  readonly today: string;
  readonly existing: ReadonlyMap<string, ExistingIntent>;
  readonly scopeNodes: readonly string[];
}

export function draftOf(
  input: TriageDraftInput,
  candidate: Candidate,
  used: Set<string>,
): { readonly intent: IntentChange; readonly completes?: string } {
  const evidence = evidenceOf(input.plan, candidate);
  const completes = completedBy(candidate, input.existing, used, input.plan.runId);
  const base = completes === undefined ? undefined : input.existing.get(completes)?.intent;
  if (completes !== undefined && base !== undefined) {
    const kept = (base.evidence ?? []).filter(
      (one) =>
        one.kind !== "eval-triage" ||
        !evidence.some(
          (now) =>
            now.kind === "eval-triage" &&
            now.runId === one.runId &&
            now.clusterId === one.clusterId,
        ),
    );
    used.add(completes);
    return {
      completes,
      intent: {
        ...base,
        statement: candidate.statement,
        scope: { ...base.scope, cohorts: candidate.cohorts },
        evidence: [...kept, ...evidence],
      },
    };
  }
  const id = freshId(candidate, input.today, (one) => {
    const item = itemOf(candidate.workflow, one);
    return input.existing.has(item) || used.has(item);
  });
  used.add(itemOf(candidate.workflow, id));
  return {
    intent: {
      id,
      workflow: candidate.workflow,
      statement: candidate.statement,
      scope: {
        cohorts: candidate.cohorts,
        ...(input.scopeNodes.length === 0 ? {} : { nodes: input.scopeNodes }),
      },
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
