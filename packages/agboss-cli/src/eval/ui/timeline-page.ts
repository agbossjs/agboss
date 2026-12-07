import type { EvalRunReport } from "@agboss/core/eval";
import { htmlDocumentOf } from "../html/document.js";
import { element, renderHtml } from "../html/html.js";
import { stepAnchor } from "../html/sections.js";
import { timelineOf } from "../html/timeline.js";
import { htmlResponse, textResponse, type EvalUiResponse } from "./ui-responses.js";

/**
 * One run's timeline on a page of its own (#888): a run of any size is read from the artifact by request and never held in the
 * report page, so the page's size bound leaves no timeline out of reach.
 */

/** Where one run's timeline is served. */
export const timelineHrefOf = (
  token: string,
  file: string,
  caseIndex: number,
  run: number,
): string =>
  `/runs/${encodeURIComponent(file)}/timeline/${String(caseIndex)}/${String(run)}?token=${token}`;

/** The page of run `run` of case `caseIndex` of `report`, or why there is none. */
export function timelinePageOf(
  report: EvalRunReport,
  input: {
    readonly file: string;
    readonly token: string;
    readonly caseIndex: number;
    readonly run: number;
  },
): EvalUiResponse {
  const { file, token, caseIndex, run } = input;
  const one = report.cases[caseIndex];
  const result = one?.runResults.find((each) => each.run === run);
  if (one === undefined || result?.trace === undefined)
    return textResponse(
      404,
      `${file} has no timeline of run ${String(run)} of case ${String(caseIndex)}`,
    );
  const back = `/runs/${encodeURIComponent(file)}?token=${token}`;
  const body = [
    element("header", {}, [
      element("nav", { "aria-label": "Run" }, [
        element("a", { href: back }, ["← The run's report"]),
      ]),
      element("h1", {}, [`${one.name} · run ${String(run)}`]),
    ]),
    element("main", {}, [timelineOf(result.trace, (index) => stepAnchor(caseIndex, run, index))]),
  ];
  return htmlResponse(htmlDocumentOf(`${one.name} — timeline`, body.map(renderHtml).join("")));
}
