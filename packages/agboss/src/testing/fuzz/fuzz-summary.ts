import { recordTestSummary } from "../test-summary.js";
import type { GraphFuzzReport, GraphFuzzViolation } from "./fuzz-types.js";

/** What `agboss test --fuzz --json` reports of one `fuzzWorkflowPaths` run (#1625): the counts and the violations, none of the paths. */
export interface FuzzSummary {
  readonly seed: number;
  /** The workflows fuzzed, by name: `agboss test --fuzz` proves those no run names itself. */
  readonly workflows: readonly string[];
  readonly pathsRun: number;
  readonly edges: number;
  readonly coveredEdges: number;
  readonly violations: readonly GraphFuzzViolation[];
}

export const fuzzSummaryOf = (report: GraphFuzzReport): FuzzSummary => ({
  seed: report.seed,
  workflows: report.workflows.map((one) => one.workflow),
  pathsRun: report.totalPathsRun,
  edges: report.workflows.reduce((sum, one) => sum + one.totalEdges, 0),
  coveredEdges: report.workflows.reduce((sum, one) => sum + one.coveredEdges.length, 0),
  violations: report.violations,
});

/** Tells `agboss test --fuzz` of the run. */
export function recordFuzzSummary(report: GraphFuzzReport): void {
  recordTestSummary("fuzz", fuzzSummaryOf(report));
}
