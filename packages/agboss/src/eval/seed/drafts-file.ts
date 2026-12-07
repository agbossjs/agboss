import {
  EVAL_DRAFTS_KIND,
  EVAL_DRAFTS_SCHEMA_VERSION,
  type EvalDraft,
  type EvalDraftsFile,
} from "./draft.js";

/** Reading an existing `<suite>.eval-drafts.json` before merging new variant drafts. */
export type DraftsFileRead =
  | { readonly kind: "read"; readonly file: EvalDraftsFile }
  | { readonly kind: "invalid"; readonly reason: string };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads an existing `<suite>.eval-drafts.json` and verifies its kind and suite name. */
export function parseDraftsFile(content: string, suite: string): DraftsFileRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { kind: "invalid", reason: "not JSON" };
  }
  if (
    !isRecord(parsed) ||
    parsed.kind !== EVAL_DRAFTS_KIND ||
    !Array.isArray(parsed.drafts) ||
    !Array.isArray(parsed.unresolved)
  )
    return { kind: "invalid", reason: `not a drafts file (kind ${EVAL_DRAFTS_KIND})` };
  if (typeof parsed.suite !== "string" || parsed.suite !== suite)
    return {
      kind: "invalid",
      reason: `drafts file belongs to suite "${String(parsed.suite)}", not "${suite}"`,
    };
  const target = typeof parsed.target === "string" ? parsed.target : suite;
  return {
    kind: "read",
    file: {
      kind: EVAL_DRAFTS_KIND,
      schemaVersion: EVAL_DRAFTS_SCHEMA_VERSION,
      suite: parsed.suite,
      target,
      drafts: parsed.drafts as readonly EvalDraft[],
      unresolved: parsed.unresolved as EvalDraftsFile["unresolved"],
    },
  };
}

/** Merges new variant drafts onto an existing drafts file (or creates a fresh one). */
export function mergeVariantDrafts(
  existing: EvalDraftsFile | undefined,
  meta: { readonly suite: string; readonly target: string },
  added: readonly EvalDraft[],
): EvalDraftsFile {
  const base: EvalDraftsFile = existing ?? {
    kind: EVAL_DRAFTS_KIND,
    schemaVersion: EVAL_DRAFTS_SCHEMA_VERSION,
    suite: meta.suite,
    target: meta.target,
    drafts: [],
    unresolved: [],
  };
  return { ...base, drafts: [...base.drafts, ...added] };
}
