import type { EvalRunReport } from "@agboss/core/eval";
import { calibrateJudges, type EvalFailureTag } from "@agboss/core/internal";
import type { HtmlElement } from "../html/html.js";
import { boundedPageOf } from "../html/bounded-page.js";
import { sizeText } from "../html/format.js";
import { calibrationSectionOf } from "./calibration-section.js";
import { indexPageOf } from "./index-page.js";
import type { ReviewSummary } from "./review-section.js";
import type { CoverageSummary } from "./coverage-section.js";
import { coveragePageOf } from "../node-coverage/html.js";
import { labelFormsOf } from "./label-forms.js";
import { suiteLabelsOf, type SuiteLabels } from "./labels-file.js";
import { runFilesOf } from "./run-folder.js";
import { saveLabel } from "./save-label.js";
import { isOwnHost, isOwnOrigin, isToken } from "./ui-guard.js";
import { draftFormOf, saveDraft, type DraftSource } from "./draft-case.js";
import { element } from "../html/html.js";
import { timelineHrefOf, timelinePageOf } from "./timeline-page.js";
import { htmlResponse, textResponse, type EvalUiResponse } from "./ui-responses.js";

export type { EvalUiResponse } from "./ui-responses.js";

/**
 * What `agboss eval ui` answers (#397 PR 3–4): `GET /` — the folder's runs; `GET /runs/<file>` —
 * that run's report page with its label forms and calibration; `POST /runs/<file>/labels` — a label
 * saved. Every request names the printed token (a POST in its form) and a loopback `Host` of the
 * server's port (DNS rebinding); a POST also comes from the server's own page (`Origin`).
 */

/** What a request says, as the routes read it. */
export interface EvalUiRequest {
  readonly method: string;
  /** The request target: path and query. */
  readonly url: string;
  readonly host: string | undefined;
  readonly origin?: string | undefined;
  /** A POST's form, as sent (`application/x-www-form-urlencoded`). */
  readonly body?: string;
}

/** What the routes serve and whom. */
export interface EvalUiSettings {
  readonly folder: string;
  readonly token: string;
  readonly port: number;
  /** Where labels are written: `eval/labels`, one `<suite>.jsonl` each. */
  readonly labelsFolder: string;
  /** The taxonomy's tags; undefined without a taxonomy file (no tags offered). */
  readonly tags: readonly EvalFailureTag[] | undefined;
  /** Who labels, as the forms start. */
  readonly labeler: string;
  /** Where "save as draft" writes a run's draft: beside the suite's file (#870). */
  readonly drafts: DraftSource;
  /** The lifecycle of the project's items from the approval ledger, as the server started (#870); none without a project. */
  readonly review?: ReviewSummary;
  /** The node-by-node coverage of the project (#867), as the server started; none without a project. */
  readonly coverage?: CoverageSummary;
}

/** A run of the folder by its file name, or the answer when there is none. */
type FoundRun =
  | { readonly kind: "run"; readonly report: EvalRunReport }
  | { readonly kind: "answer"; readonly response: EvalUiResponse };

function runOf(settings: EvalUiSettings, file: string): FoundRun {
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

const runHrefOf =
  (settings: EvalUiSettings) =>
  (file: string, fragment?: string, saved?: string): string =>
    `/runs/${encodeURIComponent(file)}?token=${settings.token}${saved === undefined ? "" : `&saved=${encodeURIComponent(saved)}`}${fragment === undefined ? "" : `#${fragment}`}`;

const coverageHrefOf = (settings: EvalUiSettings): string => `/coverage?token=${settings.token}`;

function coveragePage(settings: EvalUiSettings): EvalUiResponse {
  if (settings.coverage?.kind !== "report")
    return textResponse(404, "no coverage: the project could not be read when the server started");
  return htmlResponse(
    coveragePageOf(settings.coverage.report, {
      href: `/?token=${settings.token}`,
      label: "← All runs",
    }),
  );
}

function runPage(settings: EvalUiSettings, file: string, saved: string | null): EvalUiResponse {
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

function postLabel(settings: EvalUiSettings, file: string, form: URLSearchParams): EvalUiResponse {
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

function routeGet(settings: EvalUiSettings, url: URL): EvalUiResponse {
  if (!isToken(url.searchParams.get("token"), settings.token))
    return textResponse(403, "agboss eval ui needs the token it printed: open the URL it printed");
  if (url.pathname === "/")
    return htmlResponse(
      indexPageOf(
        settings.folder,
        runFilesOf(settings.folder),
        runHrefOf(settings),
        settings.review,
        settings.coverage === undefined
          ? undefined
          : { coverage: settings.coverage, href: coverageHrefOf(settings) },
      ),
    );
  if (url.pathname === "/coverage") return coveragePage(settings);
  const run = /^\/runs\/([^/]+)$/u.exec(url.pathname);
  const timeline = /^\/runs\/([^/]+)\/timeline\/(\d+)\/(\d+)$/u.exec(url.pathname);
  if (timeline?.[1] !== undefined) {
    const file = decodeURIComponent(timeline[1]);
    const found = runOf(settings, file);
    if (found.kind === "answer") return found.response;
    return timelinePageOf(found.report, {
      file,
      token: settings.token,
      caseIndex: Number(timeline[2]),
      run: Number(timeline[3]),
    });
  }
  if (run?.[1] !== undefined)
    return runPage(settings, decodeURIComponent(run[1]), url.searchParams.get("saved"));
  return textResponse(404, `nothing at ${url.pathname}`);
}

async function routePost(
  settings: EvalUiSettings,
  url: URL,
  request: EvalUiRequest,
): Promise<EvalUiResponse> {
  if (!isOwnOrigin(request.origin, settings.port))
    return textResponse(403, "agboss eval ui takes forms from its own pages only");
  const form = new URLSearchParams(request.body ?? "");
  if (!isToken(form.get("token"), settings.token))
    return textResponse(403, "agboss eval ui needs the token it printed in the form");
  const labels = /^\/runs\/([^/]+)\/labels$/u.exec(url.pathname);
  if (labels?.[1] !== undefined) return postLabel(settings, decodeURIComponent(labels[1]), form);
  const drafts = /^\/runs\/([^/]+)\/drafts$/u.exec(url.pathname);
  if (drafts?.[1] !== undefined) return postDraft(settings, decodeURIComponent(drafts[1]), form);
  return textResponse(404, `nothing to post to at ${url.pathname}`);
}

function postDraft(settings: EvalUiSettings, file: string, form: URLSearchParams): EvalUiResponse {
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

/** The answer to one request. */
export async function respondTo(
  request: EvalUiRequest,
  settings: EvalUiSettings,
): Promise<EvalUiResponse> {
  if (!isOwnHost(request.host, settings.port))
    return textResponse(
      403,
      "agboss eval ui answers only http://127.0.0.1 or http://localhost on its own port",
    );
  const url = new URL(request.url, "http://127.0.0.1");
  if (request.method === "GET" || request.method === "HEAD") return routeGet(settings, url);
  if (request.method === "POST") return routePost(settings, url, request);
  return textResponse(405, "agboss eval ui answers GET, HEAD and its own forms' POST", {
    Allow: "GET, HEAD, POST",
  });
}
