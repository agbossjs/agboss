import { expireRootOf, type ExpireRoot } from "./expire-root.js";
import { recoverRootOf, type RecoverRoot, type RecoverRootParts } from "./recover-root.js";
import { queuedRootRunnerOf, type QueuedRootParts, type RunQueuedRoot } from "./run-queued-root.js";

/** What a workflow's app does to a root on its own, outside a caller's `execute`: continue it, expire its pauses, run a queued one. */
export interface RootMoves {
  /** Continues one of its interrupted roots (the recovery sweep, #265 S30). */
  readonly recover: RecoverRoot;
  /** Expires the due pauses of one of its resting trees (the expiry look, #941). */
  readonly expire: ExpireRoot;
  /** Runs a root a worker claimed from the durable queue (#1614). */
  readonly runQueued: RunQueuedRoot;
}

/** The moves of one workflow's roots. */
export const rootMovesOf = (parts: RecoverRootParts & QueuedRootParts): RootMoves => ({
  recover: recoverRootOf(parts),
  expire: expireRootOf(parts),
  runQueued: queuedRootRunnerOf(parts),
});
