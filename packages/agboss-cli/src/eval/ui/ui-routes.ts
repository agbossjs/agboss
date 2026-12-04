import { indexPageOf } from "./index-page.js";
import { coveragePageOf } from "../node-coverage/html.js";
import { runFilesOf } from "./run-folder.js";
import { isOwnHost, isOwnOrigin, isToken } from "./ui-guard.js";
import { timelinePageOf } from "./timeline-page.js";
import { postDraft, postLabel, runHrefOf, runOf, runPage } from "./run-routes.js";
import type { EvalUiRequest, EvalUiSettings } from "./ui-settings.js";
import { htmlResponse, textResponse, type EvalUiResponse } from "./ui-responses.js";

export type { EvalUiResponse } from "./ui-responses.js";
export type { EvalUiRequest, EvalUiSettings } from "./ui-settings.js";

/**
 * What `agboss eval ui` answers (#397 PR 3–4): `GET /` — the folder's runs; `GET /runs/<file>` —
 * that run's report page with its label forms and calibration; `POST /runs/<file>/labels` — a label
 * saved. Every request names the printed token (a POST in its form) and a loopback `Host` of the
 * server's port (DNS rebinding); a POST also comes from the server's own page (`Origin`).
 */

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
