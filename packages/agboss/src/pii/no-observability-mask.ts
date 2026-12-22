import { redactedFilesIn } from "../a2a/files/a2a-file-scrub.js";
import type { ObservabilityMask } from "./observability-mask.js";
import { observerScopeOf, shownOf } from "./observed-value.js";
import { parsedJson } from "./parsed-json.js";

/** A trace attribute's JSON text with its files shown as `redactedFileOf` shows them; unchanged when it holds none. */
function filesShownInText(text: string): string {
  const json = parsedJson(text);
  if (json === undefined) return text;
  const shown = JSON.stringify(redactedFilesIn(json.value));
  return shown === JSON.stringify(json.value) ? text : shown;
}

/** No key to make a digest under: this mask shows a heavy field as its kind, count and bytes. */
const scope = observerScopeOf(undefined);

/**
 * A mask that keeps everything but a file's bytes (a workflow without policies and without an
 * application): those are never shown (#899 §0).
 */
export const NO_OBSERVABILITY_MASK: ObservabilityMask = {
  value: (data) => Promise.resolve(shownOf(data, scope())),
  text: (line) => line,
  isSyncOnly: true,
  valueNow: (data) => shownOf(data, scope()),
  traceData: (data) =>
    Promise.resolve(typeof data === "string" ? filesShownInText(data) : shownOf(data, scope())),
};
