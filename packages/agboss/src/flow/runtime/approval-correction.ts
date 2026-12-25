import { PauseResolution } from "../../infrastructure/pause-record.js";
import type { PauseAnswerRecord } from "./execution-record.js";

/** How a person corrected a tool approval, read from its answer: what `eval mine-traces` and the reflection rollups count (#1030, #1664). */

const isPlain = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** How a person answered a tool approval: declined, edited the call, or neither. */
export function approvalCorrectionOf(
  pause: Pick<PauseAnswerRecord, "resolution" | "toolCall" | "decision">,
): "decline" | "edit" | undefined {
  const answered =
    pause.resolution === PauseResolution.Replied || pause.resolution === PauseResolution.Decided;
  if (!answered || pause.toolCall === undefined || !isPlain(pause.decision)) return undefined;
  if (pause.decision.approved === false) return "decline";
  return pause.decision.overrideInput === undefined ? undefined : "edit";
}
