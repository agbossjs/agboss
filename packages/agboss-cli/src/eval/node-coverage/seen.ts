import type { CaseEvidence, CaseNodeFigures } from "./evidence.js";
import {
  CaseCoverageState,
  NodeState,
  type CoverageCase,
  type CoverageSuite,
  type DeclaredCounts,
  type SuiteEvidence,
} from "./model.js";

/** The cases of the selected suites with what the evidence says of each, and where a node stands by them (#867). */

export const rateOf = (part: number, whole: number): number | null =>
  whole === 0 ? null : Number((part / whole).toFixed(4));

export const emptyDeclared = (): { -readonly [K in keyof DeclaredCounts]: number } => ({
  approved: 0,
  unsigned: 0,
  draft: 0,
  stale: 0,
  retired: 0,
});

/** Counts one case into the tally of what cases are. */
export function countCase(counts: ReturnType<typeof emptyDeclared>, one: CoverageCase): void {
  switch (one.state) {
    case CaseCoverageState.Approved:
      counts.approved += 1;
      if (one.isUnsigned === true) counts.unsigned += 1;
      return;
    case CaseCoverageState.Draft:
      counts.draft += 1;
      return;
    case CaseCoverageState.Stale:
      counts.stale += 1;
      return;
    case CaseCoverageState.Retired:
      counts.retired += 1;
      return;
    case CaseCoverageState.Held:
      return;
  }
}

/** A case of a suite with what the evidence says of it. */
export interface Seen {
  readonly suite: CoverageSuite;
  readonly one: CoverageCase;
  readonly evidence: CaseEvidence | undefined;
}

export const figuresOf = (seen: Seen, node: string): CaseNodeFigures | undefined =>
  seen.evidence?.nodes[node];

export const sumOf = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + value, 0);

export const isApproved = (seen: Seen): boolean => seen.one.state === CaseCoverageState.Approved;

/** The cases of a suite with the evidence of each: a case with none was not in a run artifact or a baseline. */
export function seenOf(
  suites: readonly CoverageSuite[],
  evidence: readonly SuiteEvidence[],
): readonly Seen[] {
  const bySuite = new Map(evidence.map((one) => [one.suite, one]));
  return suites.flatMap((suite) =>
    suite.cases.map((one) => ({ suite, one, evidence: bySuite.get(suite.name)?.cases[one.name] })),
  );
}

export const visitsOf = (seen: Seen, node: string): number => figuresOf(seen, node)?.visits ?? 0;
export const liveVisitsOf = (seen: Seen, node: string): number => {
  const figures = figuresOf(seen, node);
  return figures === undefined ? 0 : figures.visits - figures.replayed;
};
export const assertedOf = (seen: Seen, node: string): number =>
  sumOf(Object.values(figuresOf(seen, node)?.assertions ?? {}));

/** Where a node stands: only approved cases are asked. */
export function stateOf(approved: readonly Seen[], node: string): NodeState {
  if (approved.length === 0) return NodeState.Undeclared;
  const visited = approved.filter((seen) => visitsOf(seen, node) > 0);
  if (visited.length === 0) return NodeState.NotRun;
  const live = visited.filter((seen) => liveVisitsOf(seen, node) > 0);
  if (live.length === 0) return NodeState.ReplayOnly;
  return live.some((seen) => assertedOf(seen, node) > 0)
    ? NodeState.Verified
    : NodeState.Unasserted;
}
