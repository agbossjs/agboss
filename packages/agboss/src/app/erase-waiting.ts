import { minutes } from "../units/index.js";
import type { Progress } from "./erase-report.js";
import { DEFAULT_DRAIN } from "./erase-surface.js";
import type { EraseOptions } from "./erase-types.js";

/** Since when the recovery sweep's looks wait for the undos of a blocked job, and the last of them: instants, in the job's progress. */
export interface Waiting {
  readonly since: number;
  readonly lookedAt: number;
}

/** Looks further apart than this were not one wait: nobody ran the job between them, so its undos get the full time again. */
const LOOKS_APART = minutes(10);

/** The wait this look goes on with, or starts: a runner that died in phase 1 left none, so the time starts over. */
export const waitingAt = (progress: Progress, now: number): Waiting => {
  const { waiting } = progress;
  return waiting !== undefined && now - waiting.lookedAt <= LOOKS_APART
    ? { since: waiting.since, lookedAt: now }
    : { since: now, lookedAt: now };
};

/** Whether a look gives the undos that are left up: the request was opened with `abandonUndo`, and its own drain time has passed. */
export const isAbandonedAt = (options: EraseOptions, waiting: Waiting): boolean =>
  options.abandonUndo === true &&
  waiting.lookedAt - waiting.since >= (options.undoDrainTimeout ?? DEFAULT_DRAIN);
