import { redactedFilesIn } from "../a2a/files/a2a-file-scrub.js";
import type { ObservabilityMask } from "./observability-mask.js";
import { NO_SUMMARY_KEY, shownOf } from "./observed-value.js";
import { parsedJson } from "./parsed-json.js";

/** A trace attribute's JSON text with its files shown as `redactedFileOf` shows them; unchanged when it holds none. */
function filesShownInText(text: string): string {
  const json = parsedJson(text);
  if (json === undefined) return text;
  const shown = JSON.stringify(redactedFilesIn(json.value));
  return shown === JSON.stringify(json.value) ? text : shown;
}

/**
 * A mask that keeps everything but a file's bytes (a workflow without policies and without an
 * application): those are never shown (#899 §0).
 */
export const NO_OBSERVABILITY_MASK: ObservabilityMask = {
  value: (data) => Promise.resolve(shownOf(data, NO_SUMMARY_KEY)),
  text: (line) => line,
  isSyncOnly: true,
  valueNow: (data) => shownOf(data, NO_SUMMARY_KEY),
  traceData: (data) =>
    Promise.resolve(
      typeof data === "string" ? filesShownInText(data) : shownOf(data, NO_SUMMARY_KEY),
    ),
};
