import type { AnswerFit } from "./answer-fit.js";
import { inTenant } from "../flow/context/tenant-scope.js";
import { expireRootOf, type ExpireRoot } from "./expire-root.js";
import type { Turn } from "../turns/index.js";
import { lookAtLeftOf, type LookAtLeft } from "./left-tree.js";
import {
  endMarkedOf,
  recoverRootOf,
  type RecoverRoot,
  type RecoverRootParts,
} from "./recover-root.js";
import { queuedRootRunnerOf, type QueuedRootParts, type RunQueuedRoot } from "./run-queued-root.js";

/** What a workflow's app does to a root on its own, outside a caller's `execute`: continue it, expire its pauses, run a queued one. */
export interface RootMoves {
  /** Continues one of its interrupted roots (the recovery sweep, #265 S30). */
  readonly recover: RecoverRoot;
  /** Expires the due pauses of one of its resting trees (the expiry look, #941). */
  readonly expire: ExpireRoot;
  /** Ends one of its roots that was cancelled, or whose undo had begun, whatever it is pinned to (#360, #1665); `true` when it was. */
  readonly endMarked: (record: Turn) => Promise<boolean>;
  /** Looks at one of its roots this instance may not move (#1665). */
  readonly lookAtLeft: LookAtLeft;
  /** Runs a root a worker claimed from the durable queue (#1614). */
  readonly runQueued: RunQueuedRoot;
  /** Whether this build can use the answers handed down to a queued child of one of its trees (#1614). */
  readonly answerFit?: AnswerFit | undefined;
}

/** The moves of one workflow's roots. */
export function rootMovesOf(parts: RecoverRootParts & QueuedRootParts): RootMoves {
  const runQueued = queuedRootRunnerOf(parts);
  return {
    recover: recoverRootOf(parts),
    expire: expireRootOf(parts),
    endMarked: endMarkedOf(parts),
    lookAtLeft: lookAtLeftOf({ deps: parts.deps, leases: parts.cancel.leases }),
    // the root is its tenant's data from the claim on, before its first pass too
    runQueued: (row) => inTenant(row.tenantId, () => runQueued(row)),
    answerFit: parts.answerFit,
  };
}
