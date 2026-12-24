import type { ChildExecutionQueueWatch } from "./child-queue-results.js";
import type { AnsweredRoot } from "./root-wakes.js";

/** What `PausedExecutionRepository.watchAnswered` takes and gives (#1614). */

export type { AnsweredRoot, ChildExecutionQueueWatch };

/** Told of each tree with an answer recorded for the workers; it never throws. */
export type OnAnswered = (root: AnsweredRoot) => void;

/** Told once each time an open watch breaks: the store opens it again itself; it never throws. */
export type OnWatchLost = (error: unknown) => void;
