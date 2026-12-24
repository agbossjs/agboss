import { minutes } from "../units/index.js";
import type { Progress } from "./erase-report.js";
import { DEFAULT_DRAIN } from "./erase-surface.js";
import type { EraseOptions } from "./erase-types.js";

/** Since when the recovery sweep's looks wait for the undos of a blocked job, in the job's progress. */
export interface Waiting {
  readonly since: number;
  /** The last look. */
  readonly lookedAt: number;
  /** The roots no cancel has reached in any of the looks: their undo has not begun. */
  readonly untold: readonly string[];
}

/** Looks further apart than this were not one wait: nobody ran the job between them, so its undos get the full time again. */
const LOOKS_APART = minutes(10);

/** What a look found: the roots whose cancel failed, and all those that are not known to be over. */
interface Looked {
  readonly at: number;
  readonly uncancelled: readonly string[];
  readonly left: readonly string[];
}

/**
 * The wait after a look: the one before goes on, or it starts here — when there was none (the first look, a runner that
 * died in phase 1), or when a live tree was told to stop only now: its undo has just begun. A root leaves `untold` once and
 * never comes back, so a store that fails now and then cannot start the time anew for ever.
 */
export function waitingAfter({ waiting: before }: Progress, look: Looked): Waiting {
  const { at: lookedAt, uncancelled, left } = look;
  if (before === undefined || lookedAt - before.lookedAt > LOOKS_APART)
    return { since: lookedAt, lookedAt, untold: uncancelled };
  const failed = new Set(uncancelled);
  const live = new Set(left);
  const isToldNow = before.untold.some((root) => !failed.has(root) && live.has(root));
  return {
    since: isToldNow ? lookedAt : before.since,
    lookedAt,
    untold: before.untold.filter((root) => failed.has(root)),
  };
}

/** Whether a look gives the undos that are left up: the request was opened with `abandonUndo`, and its own drain time has passed. */
export const isAbandonedAt = (options: EraseOptions, waiting: Waiting): boolean =>
  options.abandonUndo === true &&
  waiting.lookedAt - waiting.since >= (options.undoDrainTimeout ?? DEFAULT_DRAIN);
