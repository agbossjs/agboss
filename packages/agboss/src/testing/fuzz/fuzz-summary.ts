import { recordTestSummary } from "../test-summary.js";
import type { GraphFuzzReport } from "./fuzz-types.js";

/** What `agboss test --fuzz --json` reports of one `fuzzWorkflowPaths` run (#1625): the counts and the violations, none of the paths. */
export function recordFuzzSummary(report: GraphFuzzReport): void {
  recordTestSummary("fuzz", {
    seed: report.seed,
    workflows: report.workflows.length,
    pathsRun: report.totalPathsRun,
    edges: report.workflows.reduce((sum, one) => sum + one.totalEdges, 0),
    coveredEdges: report.workflows.reduce((sum, one) => sum + one.coveredEdges.length, 0),
    violations: report.violations,
  });
}
