import { countCase, emptyDeclared, isApproved, sumOf, type Seen } from "./seen.js";
import {
  BranchState,
  NodeState,
  type BranchCoverage,
  type CoverageInput,
  type CoverageSuite,
  type CoverageSummary,
  type NodeCoverage,
  type SuiteCoverage,
  type SuiteEvidence,
} from "./model.js";

/** The other parts of the report: a suite, the summary, and what could not be said (#867). */

export function suiteOf(suite: CoverageSuite, evidence: readonly SuiteEvidence[]): SuiteCoverage {
  const own = evidence.find((one) => one.suite === suite.name);
  const counts = emptyDeclared();
  for (const one of suite.cases) countCase(counts, one);
  const cases = Object.values(own?.cases ?? {});
  return {
    suite: suite.name,
    kind: suite.kind,
    ...(suite.workflow === undefined ? {} : { workflow: suite.workflow }),
    ...(suite.target === undefined ? {} : { target: suite.target }),
    cases: counts,
    evidence:
      own === undefined
        ? null
        : {
            source: own.source,
            file: own.file,
            ...(own.tier === undefined ? {} : { tier: own.tier }),
          },
    runs: {
      planned: sumOf(cases.map((one) => one.planned)),
      executed: sumOf(cases.map((one) => one.executed)),
      skipped: sumOf(cases.map((one) => one.skipped)),
    },
    passAtKUnknown: cases.filter((one) => one.passAtK === "unknown").length,
    passHatKUnknown: cases.filter((one) => one.passHatK === "unknown").length,
    draftFile: suite.draftFile ?? null,
  };
}

export function summaryOf(
  nodes: readonly NodeCoverage[],
  branches: readonly BranchCoverage[],
): CoverageSummary {
  const count = (state: NodeState): number => nodes.filter((one) => one.state === state).length;
  return {
    nodes: nodes.length,
    verified: count(NodeState.Verified),
    unasserted: count(NodeState.Unasserted),
    replayOnly: count(NodeState.ReplayOnly),
    notRun: count(NodeState.NotRun),
    undeclared: count(NodeState.Undeclared),
    blind: nodes.filter((one) => one.isBlind).length,
    branches: branches.length,
    unresolvedBranches: branches.filter((one) => one.state === BranchState.Unresolved).length,
  };
}

/** What the report could not say. */
export function notesOf(
  suites: readonly SuiteCoverage[],
  input: CoverageInput,
  seen: readonly Seen[],
): readonly string[] {
  const notes: string[] = [];
  for (const suite of suites) {
    if (suite.evidence === null)
      notes.push(`${suite.suite}: no run artifact or baseline: its nodes show no visit`);
  }
  const bare = input.evidence.filter(
    (one) =>
      Object.values(one.cases).length > 0 &&
      Object.values(one.cases).every(
        (found) => Object.keys(found.nodes).length === 0 && found.executed > 0,
      ),
  );
  for (const one of bare)
    notes.push(
      `${one.suite}: ${one.file} keeps no per-node figures (saved before eval coverage, or its runs reached no node): run the suite again with --save-baseline or --report`,
    );
  const unsigned = seen.filter((one) => isApproved(one) && one.one.isUnsigned === true).length;
  if (unsigned > 0)
    notes.push(
      `${String(unsigned)} unsigned cases count: the project has no baseline yet (Day 0); once it has one, only a signed case does`,
    );
  return notes;
}
