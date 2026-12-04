import { causeOptionOf, type PlainErrorOptions } from "../../core/errors.js";
import type { EvalRunReport, EvalRunResult } from "../run/report.js";
import {
  EVAL_DRAFTS_KIND,
  EVAL_DRAFTS_SCHEMA_VERSION,
  EvalDraftSource,
  type EvalDraft,
  type EvalDraftsFile,
  type ObservedToolCall,
} from "./draft.js";

/**
 * A draft from one run of a saved report (#870, `agboss eval ui`): what the run showed — the tools its
 * last turn called, the route a node suite's router took, the answer — as `observed`, never as an
 * expectation, and no `input`: the artifact keeps none, so the draft says it still needs one. Made
 * from the report alone: no execution history, no application.
 */
export function draftOfRun(report: EvalRunReport, result: EvalRunResult, name: string): EvalDraft {
  const toolCalls: readonly ObservedToolCall[] = (result.trace?.steps ?? []).flatMap((step) =>
    step.toolCalls.map((call) => ({ tool: call.tool, input: call.input })),
  );
  const route = report.target === undefined ? undefined : result.observed?.route.at(-1);
  const answer = result.trace?.output;
  return {
    name,
    source: EvalDraftSource.Run,
    observed: {
      ...(answer === undefined ? {} : { answer }),
      ...(toolCalls.length === 0 ? {} : { toolCalls }),
      ...(route === undefined ? {} : { route }),
    },
    needs: ["input"],
  };
}

/** A name a drafts file already has. */
export class EvalDraftNameTakenError extends Error {
  static readonly code = "eval.draft-name-taken" as const;
  readonly code = EvalDraftNameTakenError.code;
  override name = "EvalDraftNameTakenError";

  constructor(options: PlainErrorOptions) {
    super(options.message, causeOptionOf(options.cause));
  }
}

/** The drafts file with `draft` added; an empty one when there was none. A name already taken is refused, never replaced. */
export function withDraft(
  existing: EvalDraftsFile | undefined,
  report: EvalRunReport,
  draft: EvalDraft,
): EvalDraftsFile {
  const file: EvalDraftsFile = existing ?? {
    kind: EVAL_DRAFTS_KIND,
    schemaVersion: EVAL_DRAFTS_SCHEMA_VERSION,
    suite: report.suite,
    target: report.target?.name ?? report.start,
    drafts: [],
    unresolved: [],
  };
  if (file.drafts.some((one) => one.name === draft.name))
    throw new EvalDraftNameTakenError({
      message: `the drafts of ${file.suite} already have a draft named "${draft.name}"`,
    });
  return { ...file, drafts: [...file.drafts, draft] };
}
