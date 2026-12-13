import { createHash } from "node:crypto";
import {
  isInvariantCohort,
  TRIAGE_PLAN_KIND,
  type TriageCluster,
  type TriageOption,
  type TriagePlan,
  type TriageQuestion,
} from "@agboss/core/internal";
import {
  groupCases,
  keyCohortsOf,
  sortCases,
  type TriageCaseFacts,
  type TriageGroup,
} from "./triage-clusters.js";

/** The closed questions of a cluster and the plan that binds an answer to exactly what was asked (#1558). */

const CHOICES: readonly TriageOption[] = [
  { value: "yes", label: "Yes" },
  { value: "no", label: "No" },
  { value: "not-sure", label: "Not sure" },
];

/** The cohorts a person may pick: the non-invariant ones the cluster's cases are in, and everyone. */
export function cohortOptionsOf(cases: readonly TriageCaseFacts[]): readonly TriageOption[] {
  const named = [
    ...new Set(
      cases.flatMap((one) =>
        one.baseCohorts.filter((cohort) => cohort !== "*" && !isInvariantCohort(cohort)),
      ),
    ),
  ].sort();
  return [...named.map((value) => ({ value, label: value })), { value: "*", label: "everyone" }];
}

/** The three questions of a cluster; the second and the third are asked only when the rule changed. */
export const questionsOf = (cases: readonly TriageCaseFacts[]): readonly TriageQuestion[] => [
  {
    key: "ruleChanged",
    text: "Did a business rule, policy, or user expectation intentionally change for these cases?",
    options: CHOICES,
    multiple: false,
  },
  {
    key: "cohorts",
    text: "For which cohorts did it change?",
    options: cohortOptionsOf(cases),
    multiple: true,
    askedWhen: { key: "ruleChanged", equals: "yes" },
  },
  {
    key: "newBehaviourWanted",
    text: "Is the candidate's new outcome what you want for the selected cohort(s)?",
    options: CHOICES,
    multiple: false,
    askedWhen: { key: "ruleChanged", equals: "yes" },
  },
];

const clusterOf = (
  group: TriageGroup,
  draftSummaries: ReadonlyMap<string, readonly string[]>,
): TriageCluster => {
  const first = group.cases[0];
  if (first === undefined) throw new Error("a cluster has a case");
  return {
    clusterId: group.clusterId,
    workflow: first.workflow,
    node: first.node,
    baseCohorts: keyCohortsOf(first.baseCohorts),
    failedChecks: first.diff.failedChecks,
    caseIds: group.cases.map((one) => one.caseId),
    agreeingDrafts: first.agreeingDraftIds.map((itemId) => ({
      itemId,
      evidenceSummaries: draftSummaries.get(itemId) ?? [],
    })),
    diff: first.diff,
    questions: questionsOf(group.cases),
  };
};

/** What a plan is bound by: everything but the free text, which a person may or may not have asked to see. */
const bindingOf = (plan: Omit<TriagePlan, "planHash">): string =>
  JSON.stringify({
    ...plan,
    clusters: plan.clusters.map((one) => ({ ...one, diff: { ...one.diff, text: undefined } })),
  });

/** What the plan is made of. */
export interface TriagePlanInput {
  readonly runId: string;
  readonly suite: string;
  readonly workflow: string;
  readonly cases: readonly TriageCaseFacts[];
  readonly draftSummaries: ReadonlyMap<string, readonly string[]>;
  /** The clusters asked one case at a time, or all of them. */
  readonly split: ReadonlySet<string> | "all";
}

/** The plan: the cases sorted at $0 and the clusters left, its hash binding answers to exactly this. */
export function planOf(input: TriagePlanInput): TriagePlan {
  const sort = sortCases(input.cases);
  const groups = groupCases(sort.asked, input.split);
  const without: Omit<TriagePlan, "planHash"> = {
    kind: TRIAGE_PLAN_KIND,
    runId: input.runId,
    suite: input.suite,
    workflow: input.workflow,
    splitClusters: input.split === "all" ? [] : [...input.split].sort(),
    perCase: input.split === "all",
    prechecked: {
      judgeUnreliable: sort.judgeUnreliable,
      simulatorInvalid: sort.simulatorInvalid,
      driftOrInconclusive: sort.driftOrInconclusive,
    },
    buckets: { regression: sort.regression, structural: sort.structural },
    clusters: groups.map((one) => clusterOf(one, input.draftSummaries)),
  };
  const planHash = createHash("sha256").update(bindingOf(without)).digest("hex").slice(0, 24);
  return { ...without, planHash };
}
