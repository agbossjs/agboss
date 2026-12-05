import { htmlDocumentOf } from "../html/document.js";
import { element, renderHtml, type HtmlElement } from "../html/html.js";
import { factsOf, sectionOf } from "../html/sections.js";
import { branchesSection, nodesSection, slicesSection, suitesSection } from "./html-tables.js";
import { noteOf } from "./lines.js";
import type { EvalCoverageReport } from "./model.js";

/**
 * The coverage report as one self-contained page (#867), for `eval coverage --html` and `agboss eval ui`: each node's
 * state in words (never by colour alone), the four dimensions apart — declared, live, asserted, replayed — then the
 * health figures, the branches nothing resolves and what each figure counts.
 */

function summaryFacts(report: EvalCoverageReport): HtmlElement {
  const { summary } = report;
  return factsOf([
    [
      "Selection",
      report.selection.name === undefined
        ? report.selection.mode
        : `${report.selection.mode} ${report.selection.name}`,
    ],
    ["Nodes", String(summary.nodes)],
    ["Verified", String(summary.verified)],
    ["Live, nothing asserted", String(summary.unasserted)],
    ["Replay only", String(summary.replayOnly)],
    ["Declared, not run", String(summary.notRun)],
    ["Undeclared", String(summary.undeclared)],
    ["Blind", String(summary.blind)],
    ["Branches unresolved", `${String(summary.unresolvedBranches)} of ${String(summary.branches)}`],
  ]);
}

/** Where a page the UI serves links back to. */
export interface CoverageBack {
  readonly href: string;
  readonly label: string;
}

/** The body of the page: what `eval ui` embeds in its own and `--html` writes. */
export function coverageBodyOf(
  report: EvalCoverageReport,
  back?: CoverageBack,
): readonly HtmlElement[] {
  const header = element("header", { class: "report-header" }, [
    back === undefined
      ? false
      : element("p", {}, [element("a", { href: back.href }, [back.label])]),
    element("p", { class: "eyebrow" }, ["AGBoss eval coverage"]),
    element("h1", {}, ["Node-by-node coverage"]),
    summaryFacts(report),
  ]);
  const notes =
    report.notes.length === 0
      ? false
      : sectionOf("notes", "What this report could not say", [
          element(
            "ul",
            {},
            report.notes.map((one) => element("li", {}, [noteOf(one)])),
          ),
        ]);
  const meaning = sectionOf("denominators", "What each figure counts", [
    element(
      "dl",
      { class: "facts" },
      Object.entries(report.denominators).map(([name, text]) =>
        element("div", {}, [element("dt", {}, [name]), element("dd", {}, [text])]),
      ),
    ),
  ]);
  const main = element("main", {}, [
    nodesSection(report),
    slicesSection(report),
    branchesSection(report),
    suitesSection(report),
    notes,
    meaning,
  ]);
  return [header, main];
}

/** The whole page. */
export const coveragePageOf = (report: EvalCoverageReport, back?: CoverageBack): string =>
  htmlDocumentOf("Eval coverage", coverageBodyOf(report, back).map(renderHtml).join(""), {
    generator: "agboss eval coverage",
  });
