import { DENOMINATORS } from "./denominators.js";
import { branchesOf } from "./branches.js";
import { graphOf, reachOf, selectedOf } from "./graph.js";
import { nodeOf } from "./node.js";
import { notesOf, suiteOf, summaryOf } from "./parts.js";
import { seenOf } from "./seen.js";
import {
  EVAL_COVERAGE_KIND,
  EVAL_COVERAGE_SCHEMA_VERSION,
  type CoverageInput,
  type EvalCoverageReport,
} from "./model.js";

/**
 * The coverage of a workflow graph by the union of its suites (#867): pure, nothing is read here. A node is covered
 * (`verified`) only by an approved case that ran it live with a check that ran attributed to it; a draft, a stale
 * item, a retired case and a replayed visit are each counted apart and never as coverage.
 */

/** The coverage of the graph by the union of the selected suites. */
export function coverageOf(
  input: CoverageInput,
  selection: EvalCoverageReport["selection"],
): EvalCoverageReport {
  const graph = graphOf(input);
  const { suites, nodes: selected } = selectedOf(input, selection, graph);
  const seen = seenOf(suites, input.evidence);
  const context = { input, suites, seen, reach: reachOf(input) };
  const nodes = [...graph]
    .filter(([name]) => selected.has(name))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, entry]) => nodeOf(name, entry, context));
  const branches = branchesOf(graph, selected, seen);
  const suitesReport = [...suites]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((suite) => suiteOf(suite, input.evidence));
  return {
    kind: EVAL_COVERAGE_KIND,
    schemaVersion: EVAL_COVERAGE_SCHEMA_VERSION,
    selection,
    denominators: DENOMINATORS,
    nodes,
    branches,
    suites: suitesReport,
    summary: summaryOf(nodes, branches),
    notes: notesOf(suitesReport, input, seen),
  };
}
