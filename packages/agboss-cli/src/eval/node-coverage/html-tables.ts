import { usdText } from "../html/format.js";
import { element, type HtmlChild, type HtmlElement } from "../html/html.js";
import { sectionOf } from "../html/sections.js";
import { STATE_TEXT, branchLineOf, ms, rateText } from "./lines.js";
import {
  BranchState,
  type EvalCoverageReport,
  type NodeCoverage,
  type SuiteCoverage,
} from "./model.js";

/** The tables of the coverage page (#867): nodes, cohorts, branches, suites. */

export const cell = (children: readonly HtmlChild[]): HtmlElement => element("td", {}, children);

/** Tokens in and out where the traces kept the split, else the total. */
export const tokensText = (one: NodeCoverage): string =>
  one.health.inputTokens === null || one.health.outputTokens === null
    ? String(one.health.tokens)
    : `${String(one.health.inputTokens)} in / ${String(one.health.outputTokens)} out`;

export const head = (labels: readonly string[]): HtmlElement =>
  element("thead", {}, [
    element(
      "tr",
      {},
      labels.map((label) => element("th", { scope: "col" }, [label])),
    ),
  ]);

export function nodeRow(one: NodeCoverage): HtmlElement {
  return element("tr", {}, [
    cell([element("code", {}, [one.node])]),
    cell([
      element("span", { class: `badge badge-${one.isBlind ? "failed" : "passed"}` }, [
        STATE_TEXT[one.state],
      ]),
    ]),
    cell([one.kind]),
    cell([
      `${String(one.declared.approved)} approved`,
      one.declared.unsigned === 0 ? "" : ` (${String(one.declared.unsigned)} unsigned)`,
      ` · ${String(one.declared.draft)} draft · ${String(one.declared.stale)} stale · ${String(one.declared.retired)} retired`,
    ]),
    cell([`${String(one.live.cases)} cases · ${String(one.live.visits)} visits`]),
    cell([
      `${String(one.assertions.cases)} cases · tools ${String(one.assertions.trajectory)} · retrieval ${String(one.assertions.retrieval)} · judge ${String(one.assertions.judge)}`,
    ]),
    cell([`${String(one.replayed.visits)} visits`]),
    cell([
      `${String(one.runs.executed)} of ${String(one.runs.planned)}${one.runs.skipped === 0 ? "" : ` (${String(one.runs.skipped)} skipped)`}${one.runs.passAtKUnknown === 0 ? "" : `; pass@k unknown ${String(one.runs.passAtKUnknown)}`}${one.runs.isStabilityIncomplete ? "; stability incomplete" : ""}`,
    ]),
    cell([usdText(one.health.usd)]),
    cell([tokensText(one)]),
    cell([`${ms(one.health.latencyP50Ms)} / ${ms(one.health.latencyP95Ms)}`]),
    cell([`${rateText(one.health.retryRate)} / ${rateText(one.health.judgeRetryRate)}`]),
  ]);
}

export function nodesSection(report: EvalCoverageReport): HtmlElement {
  return sectionOf("nodes", "Nodes", [
    report.nodes.length === 0
      ? element("p", { class: "muted" }, ["No node in this selection."])
      : element("div", { class: "table-scroll" }, [
          element("table", {}, [
            head([
              "Node",
              "State",
              "Kind",
              "Declared",
              "Live",
              "Asserted",
              "Replayed",
              "Runs",
              "Spend",
              "Tokens",
              "Latency p50 / p95",
              "Retries DTO / judge",
            ]),
            element("tbody", {}, report.nodes.map(nodeRow)),
          ]),
        ]),
  ]);
}

export function slicesSection(report: EvalCoverageReport): HtmlElement | false {
  const rows = report.nodes.flatMap((one) =>
    one.slices.map((slice) =>
      element("tr", {}, [
        cell([element("code", {}, [one.node])]),
        cell([slice.cohort]),
        cell([String(slice.cases)]),
        cell([`${String(slice.passed)}/${String(slice.executed)}`]),
        cell([rateText(slice.passRate)]),
        cell([
          slice.passRateDelta === null
            ? "—"
            : `${slice.passRateDelta > 0 ? "+" : ""}${rateText(slice.passRateDelta)}`,
        ]),
      ]),
    ),
  );
  if (rows.length === 0) return false;
  return sectionOf("slices", "Cohorts", [
    element("div", { class: "table-scroll" }, [
      element("table", {}, [
        head(["Node", "Cohort", "Cases", "Passed runs", "Pass rate", "Against the baseline"]),
        element("tbody", {}, rows),
      ]),
    ]),
  ]);
}

export function branchesSection(report: EvalCoverageReport): HtmlElement | false {
  if (report.branches.length === 0) return false;
  return sectionOf("branches", "Branches", [
    element(
      "ul",
      {},
      report.branches.map((one) =>
        element("li", {}, [
          element(
            "span",
            { class: `badge badge-${one.state === BranchState.Resolved ? "passed" : "failed"}` },
            [one.state],
          ),
          ` ${branchLineOf(one)}`,
        ]),
      ),
    ),
  ]);
}

export function suiteRow(one: SuiteCoverage): HtmlElement {
  return element("tr", {}, [
    cell([element("code", {}, [one.suite])]),
    cell([
      one.kind === "node"
        ? `node ${one.target ?? "(not in a workflow)"}`
        : `workflow ${one.workflow ?? "?"}`,
    ]),
    cell([
      `${String(one.cases.approved)} approved · ${String(one.cases.draft)} draft · ${String(one.cases.stale)} stale · ${String(one.cases.retired)} retired`,
    ]),
    cell([
      one.evidence === null
        ? "none"
        : `${one.evidence.source} ${one.evidence.file}${one.evidence.tier === undefined ? "" : ` (${one.evidence.tier})`}`,
    ]),
    cell([
      `${String(one.runs.executed)} of ${String(one.runs.planned)} (${String(one.runs.skipped)} skipped)`,
    ]),
    cell([`${String(one.passAtKUnknown)} / ${String(one.passHatKUnknown)}`]),
    cell([
      one.draftFile === null
        ? "—"
        : `${String(one.draftFile.drafts)} drafts · ${String(one.draftFile.unresolved)} unresolved`,
    ]),
  ]);
}

export function suitesSection(report: EvalCoverageReport): HtmlElement {
  return sectionOf("suites", "Suites", [
    element("div", { class: "table-scroll" }, [
      element("table", {}, [
        head([
          "Suite",
          "Covers",
          "Cases",
          "Evidence",
          "Runs executed",
          "pass@k / pass^k unknown",
          "Drafts file",
        ]),
        element("tbody", {}, report.suites.map(suiteRow)),
      ]),
    ]),
  ]);
}
