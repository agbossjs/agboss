import type {
  EvalCaseReport,
  EvalPassOutcome,
  EvalRunReport,
  EvalRunResult,
} from "@agboss/core/eval";
import { firstFailureOfCase } from "../run-report.js";
import { ATTEMPT_SYMBOLS, attemptStatusOf } from "./attempts.js";
import { element, type HtmlElement } from "./html.js";
import { expectationView } from "./expectation-view.js";
import { runDetails } from "./run-details.js";
import {
  caseAnchor,
  isTimelineShown,
  runAnchor,
  sectionOf,
  type ReportSection,
  type ReportView,
} from "./sections.js";

/**
 * The cases (#397 PR 1): one entry per case — pass@k / pass^k, a dot per attempt 1…k linked to that
 * run's details, its first failure — under a filter (all, not pass^k, unstable) the page's script
 * turns on; without the script every case shows.
 */

/** The filters' values, read by the page's script from `data-filter` / the cases' data. */
export enum CaseFilter {
  All = "all",
  Failing = "failing",
  Unstable = "unstable",
}

function dotOf(caseIndex: number, result: EvalRunResult): HtmlElement {
  const status = attemptStatusOf(result);
  const label = `Run ${String(result.run)}: ${status}`;
  return element("li", {}, [
    element(
      "a",
      {
        class: `dot dot-${status}`,
        href: `#${runAnchor(caseIndex, result.run)}`,
        "data-opens": true,
        title: label,
        "aria-label": label,
      },
      [ATTEMPT_SYMBOLS[status]],
    ),
  ]);
}

const badge = (text: string, tone: string): HtmlElement =>
  element("span", { class: `badge badge-${tone}` }, [text]);

/** pass@k or pass^k as a badge: an unknown one (skipped runs, none passed) is neutral, never passed or failed (#864). */
function outcomeBadge(label: string, outcome: EvalPassOutcome): HtmlElement {
  if (outcome === "unknown") return badge(`${label} unknown`, "neutral");
  return badge(`${label} ${outcome ? "yes" : "no"}`, outcome ? "passed" : "failed");
}

/** How many runs ran and passed; the skipped ones, and why, when there are some. */
function runsText(found: EvalCaseReport): string {
  const ran = `${String(found.passed)} of ${String(found.executed)} runs passed`;
  if (found.skipped === 0) return ran;
  return `${ran}; ${String(found.skipped)} of ${String(found.planned)} planned skipped (${found.stopReason ?? "not run"})`;
}

function badgesOf(found: EvalCaseReport, k: string): HtmlElement {
  return element("p", { class: "badges" }, [
    outcomeBadge(`pass@${k}`, found.passAtK),
    outcomeBadge(`pass^${k}`, found.passHatK),
    found.isUnstable && badge("unstable", "unstable"),
    element("span", { class: "muted" }, [runsText(found)]),
  ]);
}

function firstFailure(found: EvalCaseReport): HtmlElement | undefined {
  const why = firstFailureOfCase(found);
  return why === ""
    ? undefined
    : element("p", { class: "first-failure" }, [`First failure — ${why}`]);
}

function caseEntry(
  report: EvalRunReport,
  found: EvalCaseReport,
  index: number,
  view: ReportView,
): HtmlElement {
  const anchor = caseAnchor(index);
  const k = String(report.runs);
  return element(
    "li",
    {
      class: "case",
      id: anchor,
      "data-passes-all": String(found.passHatK === true),
      "data-unstable": String(found.isUnstable),
    },
    [
      element("article", { "aria-labelledby": `${anchor}-title` }, [
        element("h3", { id: `${anchor}-title` }, [found.name]),
        badgesOf(found, k),
        element(
          "ol",
          { class: "attempts", "aria-label": `Runs of ${found.name}` },
          found.runResults.map((result) => dotOf(index, result)),
        ),
        firstFailure(found),
        found.expectation !== undefined && expectationView(found.expectation),
        ...found.runResults.map((result) =>
          runDetails(
            index,
            result,
            isTimelineShown(found, view.timelines),
            view.runExtrasOf?.(index, found, result),
            view.timelineHrefOf?.(index, result.run),
          ),
        ),
      ]),
    ],
  );
}

function filterButton(filter: CaseFilter, label: string, count: number): HtmlElement {
  const isPressed = filter === CaseFilter.All;
  return element(
    "button",
    { type: "button", "data-filter": filter, "aria-pressed": String(isPressed) },
    [`${label} (${String(count)})`],
  );
}

function filtersOf(report: EvalRunReport): HtmlElement {
  const k = String(report.runs);
  const { cases } = report;
  return element(
    "div",
    {
      class: "filters",
      role: "group",
      "aria-label": "Show cases",
      "data-filters": true,
      hidden: true,
    },
    [
      filterButton(CaseFilter.All, "All", cases.length),
      filterButton(
        CaseFilter.Failing,
        `Not pass^${k}`,
        cases.filter((found) => found.passHatK !== true).length,
      ),
      filterButton(
        CaseFilter.Unstable,
        "Unstable",
        cases.filter((found) => found.isUnstable).length,
      ),
    ],
  );
}

export const CASES_SECTION: ReportSection = {
  isShownFor: () => true,
  render: (report: EvalRunReport, view: ReportView) =>
    sectionOf("cases", "Cases", [
      filtersOf(report),
      report.cases.length === 0
        ? element("p", { class: "muted" }, ["The suite has no cases."])
        : element(
            "ol",
            { class: "cases" },
            report.cases.map((found, index) => caseEntry(report, found, index, view)),
          ),
    ]),
};
