import { blank, commandLineOf } from "../cli/command-line.js";
import { createHash } from "node:crypto";
import {
  FailureAttribution,
  isInvariantCohort,
  TriageRegressionReason,
  type TriageDiff,
  type TriageLocked,
  type TriagePrechecked,
  type TriageStructural,
} from "@agboss/core/internal";

/**
 * The $0 half of `agboss eval triage` (#1558): every failed or stale approved case is sorted without a question
 * where the run already says what it is — a harness problem, an invariant, a change that moved nothing semantic —
 * and the rest are clustered by what they share, so 50 red cases with two causes are two sets of questions.
 */

/** What is known of one approved case that failed or went stale. */
export interface TriageCaseFacts {
  /** The item id, `case:<suite>/<name>`. */
  readonly caseId: string;
  readonly workflow: string;
  /** The node a suite of one node ran, else the workflow's start. */
  readonly node: string;
  /** The cohorts the case had when it was signed, else the ones it has now. */
  readonly baseCohorts: readonly string[];
  readonly attribution?: FailureAttribution | undefined;
  /** It guards an invariant, by its signature, its cohorts, its flag or a failed tool invariant. */
  readonly isInvariant: boolean;
  /** Stale, and no part that says what is right moved: only a structural signature is left to give. */
  readonly isStructuralOnly: boolean;
  /** The unsigned drafts of the workflow that the run says cover the case. */
  readonly agreeingDraftIds: readonly string[];
  readonly diff: TriageDiff;
}

/** A harness problem the run names: what to do about it instead of asking. */
type HarnessProblem =
  | FailureAttribution.JudgeUnreliable
  | FailureAttribution.SimulatorInvalid
  | FailureAttribution.SuspectedProviderDrift
  | FailureAttribution.Inconclusive;

/** What to do about each, and what is not yet known while it stands. */
const NEXT_STEP: Readonly<Record<HarnessProblem, string>> = {
  [FailureAttribution.JudgeUnreliable]:
    "agboss eval calibrate: the judge that scored it is not reliable, so nothing about the case is known yet",
  [FailureAttribution.SimulatorInvalid]:
    "fix the simulator (eval.simulator-invalid) and run the suite again",
  [FailureAttribution.SuspectedProviderDrift]:
    "run the suite again and verify the provider drift (agboss eval diff): the manifest of the node is unchanged",
  [FailureAttribution.Inconclusive]:
    "run the suite again with more runs: the samples do not decide",
};

/** The sort of every case that needs no answer. */
export interface TriageSort {
  readonly judgeUnreliable: readonly TriagePrechecked[];
  readonly simulatorInvalid: readonly TriagePrechecked[];
  readonly driftOrInconclusive: readonly TriagePrechecked[];
  readonly regression: readonly TriageLocked[];
  readonly structural: readonly TriageStructural[];
  /** What is left for a person. */
  readonly asked: readonly TriageCaseFacts[];
}

const prechecked = (one: TriageCaseFacts, kind: HarnessProblem): TriagePrechecked => ({
  caseId: one.caseId,
  nextStep: NEXT_STEP[kind],
});

/** Sorts the cases at $0: harness problems first, then invariants, then a signature of no semantic change. */
export function sortCases(cases: readonly TriageCaseFacts[]): TriageSort {
  const out = {
    judgeUnreliable: [] as TriagePrechecked[],
    simulatorInvalid: [] as TriagePrechecked[],
    driftOrInconclusive: [] as TriagePrechecked[],
    regression: [] as TriageLocked[],
    structural: [] as TriageStructural[],
    asked: [] as TriageCaseFacts[],
  };
  for (const one of cases) {
    const kind = one.attribution;
    if (kind === FailureAttribution.JudgeUnreliable)
      out.judgeUnreliable.push(prechecked(one, kind));
    else if (kind === FailureAttribution.SimulatorInvalid)
      out.simulatorInvalid.push(prechecked(one, kind));
    else if (
      kind === FailureAttribution.SuspectedProviderDrift ||
      kind === FailureAttribution.Inconclusive
    )
      out.driftOrInconclusive.push(prechecked(one, kind));
    else if (one.isInvariant)
      out.regression.push({ caseId: one.caseId, reason: TriageRegressionReason.Invariant });
    else if (one.isStructuralOnly)
      out.structural.push({
        caseId: one.caseId,
        nextStep: commandLineOf("eval approve", [
          ["kind", "structural"],
          ["item", one.caseId],
          ["reason", blank('"<why nothing about what is right moved>"')],
        ]),
      });
    else out.asked.push(one);
  }
  return out;
}

const hashOf = (parts: readonly unknown[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12);

/** The cohorts of a cluster's key: what an intent change could name, sorted; `*` only when nothing else is left. */
export const keyCohortsOf = (baseCohorts: readonly string[]): readonly string[] => {
  const named = baseCohorts.filter((one) => one !== "*" && !isInvariantCohort(one));
  return named.length === 0 ? ["*"] : [...new Set(named)].sort();
};

/** What a cluster's cases share: the id its answers are given under. */
export function clusterIdOf(one: TriageCaseFacts): string {
  return `c-${hashOf([
    one.workflow,
    one.node,
    keyCohortsOf(one.baseCohorts),
    one.diff.failedChecks,
    [...one.agreeingDraftIds].sort(),
  ])}`;
}

/** The id of a case asked on its own, from the cluster it left. */
export const splitIdOf = (clusterId: string, caseId: string): string =>
  `${clusterId}~${hashOf([caseId])}`;

/** The cases of a group: never none, so a group always has its first. */
type Members = readonly [TriageCaseFacts, ...TriageCaseFacts[]];

/** One group of cases that share a cause. */
export interface TriageGroup {
  readonly clusterId: string;
  /** The cluster a split case left. */
  readonly splitFrom?: string;
  readonly cases: Members;
}

/**
 * The cases grouped by what they share. A cluster in `split` (or every cluster with `all`) is asked one case at a
 * time: each case its own group, under an id made from the cluster's and its own.
 */
export function groupCases(
  cases: readonly TriageCaseFacts[],
  split: ReadonlySet<string> | "all",
): readonly TriageGroup[] {
  const groups = new Map<string, [TriageCaseFacts, ...TriageCaseFacts[]]>();
  for (const one of cases) {
    const id = clusterIdOf(one);
    const known = groups.get(id);
    if (known === undefined) groups.set(id, [one]);
    else known.push(one);
  }
  return [...groups]
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([clusterId, members]): TriageGroup[] => {
      const sorted = members.sort((left, right) => left.caseId.localeCompare(right.caseId));
      if (split !== "all" && !split.has(clusterId)) return [{ clusterId, cases: sorted }];
      return sorted.map((one) => ({
        clusterId: splitIdOf(clusterId, one.caseId),
        splitFrom: clusterId,
        cases: [one],
      }));
    });
}
