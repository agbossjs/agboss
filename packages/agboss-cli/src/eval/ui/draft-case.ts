import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { EvalCaseReport, EvalRunReport, EvalRunResult } from "@agboss/core/eval";
import {
  draftOfRun,
  EVAL_DRAFTS_KIND,
  EvalDraftNameTakenError,
  withDraft,
  type EvalDraft,
  type EvalDraftsFile,
} from "@agboss/core/internal";
import { applicationPathOf } from "../../cli/application-path.js";
import { CliError } from "../../cli/errors.js";
import type { CommandContext } from "../../cli/context.js";
import { ScaffoldError } from "../../scaffold/errors.js";
import { evalSuiteSourceOf } from "../../scaffold/generate-eval-case.js";
import { element, type HtmlElement } from "../html/html.js";
import { runAnchor } from "../html/sections.js";
import { writeAtomically } from "./atomic-write.js";
import { seeOther, textResponse, type EvalUiResponse } from "./ui-responses.js";

/**
 * "Save as draft" in `agboss eval ui` (#870, decision 100): a run of the report on the page written into
 * the suite's `<suite>.eval-drafts.json` beside its file — a draft, never a case: it gates nothing and has
 * no input (the artifact keeps none). It is made from the report alone: no execution history is read and
 * no suite file is edited. The drafts file is written whole and atomically, only while it is the one the
 * page was made from (its ETag; else 409), never over a draft of the same name (409). A person turns a draft
 * into a case by writing it into the suite's `cases` and signing it (`agboss eval approve --case`).
 */

/** Where drafts are saved: the project of the page, or why the button cannot work. */
export type DraftSource =
  | {
      readonly kind: "on";
      /** The project's root (where package.json is): the suites' files are found under it. */
      readonly root: string;
      /** `--application`, when given (else package.json's). */
      readonly application: string | undefined;
    }
  | { readonly kind: "off"; readonly reason: string };

/** The source of `agboss eval ui`: on when the application's path is known, off with the reason when it is not. */
export function draftSourceOf(
  context: CommandContext,
  application: string | undefined,
): DraftSource {
  try {
    applicationPathOf(context);
  } catch (error) {
    if (error instanceof CliError && error.code === "application.path-not-set")
      return {
        kind: "off",
        reason:
          'no application here — set "agboss": { "application" } in package.json, or start agboss eval ui with --application',
      };
    throw error;
  }
  return { kind: "on", root: context.io.cwd, application };
}

/** A file's ETag: what the page saw (the empty text for a file that is not there yet). */
export const etagOf = (content: string): string =>
  createHash("sha256").update(content, "utf8").digest("hex").slice(0, 32);

/** The drafts file of the suite, where it is or would be, and what is in it now. */
function draftsFileOf(source: Extract<DraftSource, { kind: "on" }>, suite: string) {
  try {
    const found = evalSuiteSourceOf(source.root, { application: source.application, suite });
    const path = join(dirname(found.file.path), `${suite}.eval-drafts.json`);
    const full = join(source.root, path);
    const content = existsSync(full) ? readFileSync(full, "utf8") : "";
    return { kind: "found", path, full, content, etag: etagOf(content) } as const;
  } catch (error) {
    if (error instanceof ScaffoldError || error instanceof CliError)
      return { kind: "missing", reason: error.message } as const;
    throw error;
  }
}

/** What a run's draft form needs. */
export interface DraftFormContext {
  readonly source: DraftSource;
  readonly action: string;
  readonly token: string;
  readonly report: EvalRunReport;
}

/** A name for the new draft: the case's and the run's. */
const suggestedName = (found: EvalCaseReport, result: EvalRunResult): string =>
  `${found.name}-run-${String(result.run)}`;

/** The run's "save as draft" form, or why there is none. */
export function draftFormOf(
  context: DraftFormContext,
  caseIndex: number,
  found: EvalCaseReport,
  result: EvalRunResult,
): HtmlElement {
  const { source } = context;
  const note = (text: string): HtmlElement =>
    element("p", { class: "muted draft" }, [`Save as draft: ${text}`]);
  if (source.kind === "off") return note(source.reason);
  const state = draftsFileOf(source, context.report.suite);
  if (state.kind === "missing") return note(state.reason);
  const id = `draft-${String(caseIndex + 1)}-${String(result.run)}`;
  return element("form", { method: "post", action: context.action, class: "label-form draft" }, [
    element("input", { type: "hidden", name: "token", value: context.token }),
    element("input", { type: "hidden", name: "run", value: `${found.name}#${String(result.run)}` }),
    element("input", { type: "hidden", name: "etag", value: state.etag }),
    element("label", { for: `${id}-name` }, [
      `Save run ${String(result.run)} as a draft of ${context.report.suite} (${state.path}; a draft gates nothing), named `,
    ]),
    element("input", {
      type: "text",
      name: "name",
      id: `${id}-name`,
      value: suggestedName(found, result),
      required: true,
      maxlength: 120,
    }),
    element("button", { type: "submit" }, ["Save as draft"]),
  ]);
}

/** What saving needs besides the form. */
export interface SaveDraftContext {
  readonly source: DraftSource;
  readonly report: EvalRunReport;
  readonly runPage: (fragment: string, saved?: string) => string;
}

/** The run a form names (`<case>#<n>`), when the report has it. */
function runOfForm(report: EvalRunReport, run: string) {
  const at = run.lastIndexOf("#");
  const caseIndex = report.cases.findIndex((found) => found.name === run.slice(0, at));
  const result = report.cases[caseIndex]?.runResults.find(
    (each) => String(each.run) === run.slice(at + 1),
  );
  return result === undefined ? undefined : { caseIndex, result };
}

/** The drafts file as it is, or none; one that is not a drafts file of this suite is refused, never overwritten. */
function existingDraftsOf(content: string, path: string): EvalDraftsFile | undefined {
  if (content === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new CliError(
      "language",
      "eval.drafts-invalid",
      `${path} is not JSON: fix or remove it, nothing was written`,
    );
  }
  if ((parsed as { kind?: unknown } | null)?.kind !== EVAL_DRAFTS_KIND)
    throw new CliError(
      "language",
      "eval.drafts-invalid",
      `${path} is not an ${EVAL_DRAFTS_KIND} file: nothing was written`,
    );
  return parsed as EvalDraftsFile;
}

/** The name and the run of the form; undefined when either is missing. */
function formOfDraft(report: EvalRunReport, form: URLSearchParams) {
  const name = (form.get("name") ?? "").trim();
  const run = runOfForm(report, form.get("run") ?? "");
  return name === "" || run === undefined ? undefined : { name, run };
}

/** The draft the form asks for, written into the drafts file (the ETag already checked). */
function written(
  state: { readonly path: string; readonly full: string; readonly content: string },
  report: EvalRunReport,
  draft: EvalDraft,
): void {
  const drafts = withDraft(existingDraftsOf(state.content, state.path), report, draft);
  writeAtomically(state.full, `${JSON.stringify(drafts, null, 2)}\n`);
}

/** `POST /runs/<file>/drafts`: the run as a new draft of the suite, or why not. */
export function saveDraft(context: SaveDraftContext, form: URLSearchParams): EvalUiResponse {
  const { source, report } = context;
  if (source.kind === "off") return textResponse(409, `cannot save a draft: ${source.reason}`);
  const asked = formOfDraft(report, form);
  if (asked === undefined)
    return textResponse(400, "the form needs a name and a run of this report");
  const { name, run } = asked;
  const state = draftsFileOf(source, report.suite);
  if (state.kind === "missing") return textResponse(409, state.reason);
  if (state.etag !== form.get("etag"))
    return textResponse(
      409,
      `${state.path} changed since this page was made: reload it and save again`,
    );
  try {
    written(state, report, draftOfRun(report, run.result, name));
  } catch (error) {
    if (error instanceof EvalDraftNameTakenError || error instanceof CliError)
      return textResponse(409, error.message);
    throw error;
  }
  return seeOther(context.runPage(runAnchor(run.caseIndex, run.result.run), name));
}

/** What `agboss eval ui` says of drafts, in one line. */
export const draftsLine = (source: DraftSource): string =>
  source.kind === "on"
    ? "drafts: saved beside each suite's file, as <suite>.eval-drafts.json"
    : `drafts: off — ${source.reason}`;
