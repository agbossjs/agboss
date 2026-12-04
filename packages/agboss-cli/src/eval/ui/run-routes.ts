import type { EvalRunReport } from "@agboss/core/eval";
import { calibrateJudges } from "@agboss/core/internal";
import type { HtmlElement } from "../html/html.js";
import { element } from "../html/html.js";
import { boundedPageOf } from "../html/bounded-page.js";
import { sizeText } from "../html/format.js";
import { calibrationSectionOf } from "./calibration-section.js";
import { draftFormOf, saveDraft } from "./draft-case.js";
import { labelFormsOf } from "./label-forms.js";
import { suiteLabelsOf, type SuiteLabels } from "./labels-file.js";
import { runFilesOf } from "./run-folder.js";
import { saveLabel } from "./save-label.js";
import { timelineHrefOf } from "./timeline-page.js";
import { htmlResponse, textResponse, type EvalUiResponse } from "./ui-responses.js";
import type { EvalUiSettings } from "./ui-settings.js";

/** The pages and forms of one run of the folder (`agboss eval ui`): the run's report, its labels and its drafts. */

/** A run of the folder by its file name, or the answer when there is none. */
type FoundRun =
  | { readonly kind: "run"; readonly report: EvalRunReport }
  | { readonly kind: "answer"; readonly response: EvalUiResponse };

export function runOf(settings: EvalUiSettings, file: string): FoundRun {
  const found = runFilesOf(settings.folder).find((each) => each.file === file);
  if (found === undefined)
    return {
      kind: "answer",
      response: textResponse(404, `no run artifact named ${file} in ${settings.folder}`),
    };
  if (found.kind === "invalid")
    return {
      kind: "answer",
      response: textResponse(
        422,
        `${file} is not a run artifact this agboss reads: ${found.reason}`,
      ),
    };
  return { kind: "run", report: found.report };
}

/** The calibration section of a run, when its suite's labels can be read. */
function calibrationOf(report: EvalRunReport, labels: SuiteLabels): HtmlElement[] {
  if (labels.kind === "invalid") return [];
  const calibrated = calibrateJudges(report, labels.labels);
  return calibrated.kind === "calibrated"
    ? [calibrationSectionOf(calibrated.calibration, labels.file)]
    : [];
}

export const runHrefOf =
  (settings: EvalUiSettings) =>
  (file: string, fragment?: string, saved?: string): string =>
    `/runs/${encodeURIComponent(file)}?token=${settings.token}${saved === undefined ? "" : `&saved=${encodeURIComponent(saved)}`}${fragment === undefined ? "" : `#${fragment}`}`;

export function runPage(
  settings: EvalUiSettings,
  file: string,
  saved: string | null,
): EvalUiResponse {
  const found = runOf(settings, file);
  if (found.kind === "answer") return found.response;
  const { report } = found;
  const labels = suiteLabelsOf(settings.labelsFolder, report.suite);
  const given = labels.kind === "read" ? labels.labels : [];
  const action = `/runs/${encodeURIComponent(file)}`;
  const labelling = {
    action: `${action}/labels`,
    token: settings.token,
    labeler: settings.labeler,
    tags: settings.tags ?? [],
    labels: given,
  };
  const drafts = {
    source: settings.drafts,
    action: `${action}/drafts`,
    token: settings.token,
    report,
  };
  const bounded = boundedPageOf(report, {
    back: { href: `/?token=${settings.token}`, label: "← All runs" },
    ...(saved === null
      ? {}
      : { notice: `Saved as the draft "${saved}" of ${report.suite} (it gates nothing).` }),
    sections: calibrationOf(report, labels),
    isPostingForms: true,
    timelineHrefOf: (caseIndex, run) => timelineHrefOf(settings.token, file, caseIndex, run),
    runExtrasOf: (caseIndex, each, result) =>
      element("div", { class: "run-extras" }, [
        labelFormsOf(labelling, caseIndex, each, result),
        draftFormOf(drafts, caseIndex, each, result),
      ]),
  });
  if (bounded.kind === "too-large")
    return textResponse(
      413,
      `the page of ${file} would be ${sizeText(bounded.bytes)} without any timeline: too large to show`,
    );
  return htmlResponse(bounded.page);
}

export function postLabel(
  settings: EvalUiSettings,
  file: string,
  form: URLSearchParams,
): EvalUiResponse {
  const found = runOf(settings, file);
  if (found.kind === "answer") return found.response;
  return saveLabel(
    {
      file,
      report: found.report,
      labelsFolder: settings.labelsFolder,
      tags: settings.tags,
      runPage: (fragment) => runHrefOf(settings)(file, fragment),
    },
    form,
  );
}

export function postDraft(
  settings: EvalUiSettings,
  file: string,
  form: URLSearchParams,
): EvalUiResponse {
  const found = runOf(settings, file);
  if (found.kind === "answer") return found.response;
  return saveDraft(
    {
      source: settings.drafts,
      report: found.report,
      runPage: (fragment, saved) => runHrefOf(settings)(file, fragment, saved),
    },
    form,
  );
}
