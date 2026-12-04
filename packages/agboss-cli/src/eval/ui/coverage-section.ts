import { element, type HtmlElement } from "../html/html.js";
import { factsOf, sectionOf } from "../html/sections.js";
import type { EvalCoverageReport } from "../node-coverage/model.js";

/**
 * What `agboss eval ui` shows of the node-by-node coverage (#867): the union of the suites over the graph, read when
 * the server started from the folder's run artifacts (the newest of each suite) and the suites' baselines. The page
 * is the report's own, one click away; a project the UI cannot read is said with its reason, never left out.
 */

/** The coverage of the project as the UI has it. */
export type CoverageSummary =
  | { readonly kind: "report"; readonly report: EvalCoverageReport }
  | { readonly kind: "problem"; readonly problem: string };

/** The section of the index page: the counts and the way to the full page. */
export function coverageSectionOf(coverage: CoverageSummary, href: string): HtmlElement {
  if (coverage.kind === "problem")
    return sectionOf("coverage", "Coverage", [
      element("p", { class: "muted" }, [`Node coverage is not shown: ${coverage.problem}`]),
    ]);
  const { summary } = coverage.report;
  return sectionOf("coverage", "Coverage", [
    factsOf([
      ["Nodes", String(summary.nodes)],
      ["Verified", String(summary.verified)],
      ["Blind", String(summary.blind)],
      ["Replay only", String(summary.replayOnly)],
      [
        "Branches unresolved",
        `${String(summary.unresolvedBranches)} of ${String(summary.branches)}`,
      ],
    ]),
    element("p", {}, [element("a", { href }, ["The coverage of every node"])]),
  ]);
}
