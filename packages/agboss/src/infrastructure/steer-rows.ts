import { z } from "zod";
import { parsedStoredJson } from "../core/stored-json.js";
import { erasedFencedOf } from "../app/cancel-fenced.js";
import { ErasureInProgressError } from "../core/erasure-errors.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import {
  StatusTrigger,
  ThreadStatus,
  type NewStatusTransition,
  type StatusLog,
} from "../turns/index.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { StartKeys } from "./execution-erasure.js";
import type {
  PendingSteer,
  SteerClaim,
  SteerRecording,
  SteerTransition,
} from "./execution-steer.js";

/**
 * The rules every store applies to a tree's pending directive (#1529), inside its own transaction: what
 * refuses a steer, the status-history row it writes, and what a claim and a clear decide. Loaded with the
 * first steer, never by the root import.
 */

/** What a steer's checks read of the tree's fence row. */
export interface SteerFenceFacts {
  readonly isErased: boolean;
  readonly isCancelRequested: boolean;
  readonly isStopRequested: boolean;
  readonly isHeld: boolean;
  /** The owner and the thread the row was started for (#1471): an erasure of either blocks the steer too. */
  readonly ownerId?: string | undefined;
  readonly threadId?: string | undefined;
}

/** `ExecutionError.Erased` for a tree erased for good: no directive is ever written on it. */
function assertNotErased(tree: ExecutionTree, fence: SteerFenceFacts | undefined): void {
  if (fence?.isErased !== true) return;
  const { tenantId, rootExecutionId } = tree;
  throw erasedFencedOf({
    scopeKey: "steer",
    tenantId,
    leaseExecutionId: rootExecutionId,
    rootExecutionId,
    token: 0,
    name: "recordSteer",
  });
}

/** `AlreadyTerminal` for a tree being cancelled or stopped, `Held` for one the framework holds. */
function assertMoving(fence: SteerFenceFacts | undefined): void {
  if (fence === undefined) return;
  if (fence.isCancelRequested || fence.isStopRequested)
    throw new ExecutionError.AlreadyTerminal({
      message: `the execution is being ${fence.isCancelRequested ? "cancelled" : "stopped"}: it takes no directive`,
    });
  if (fence.isHeld)
    throw new ExecutionError.Held({
      message: "the execution is held by the framework: lift the hold before steering it",
    });
}

/**
 * Throws why the tree takes no directive — in #1336 Decision 46's order: erased for good, an erasure in
 * phase 1 (of the keys the call names or the row keeps), a cancel or stop under way, the framework's hold —
 * or returns. `isBlocked` asks the store's erasure blocks by keys.
 */
export function assertSteerable(
  tree: ExecutionTree,
  recording: Pick<SteerRecording, "ownerId" | "transition">,
  fence: SteerFenceFacts | undefined,
  isBlocked: (keys: StartKeys) => boolean,
): void {
  assertNotErased(tree, fence);
  const { tenantId } = tree;
  const given = { tenantId, ownerId: recording.ownerId, threadId: recording.transition.threadId };
  const kept = { tenantId, ownerId: fence?.ownerId, threadId: fence?.threadId };
  if (isBlocked(given) || isBlocked(kept)) throw new ErasureInProgressError();
  assertMoving(fence);
}

/** The status-history row of a steer: the thread's last status kept, the trigger `steer`. */
export function steerStatusRowOf(log: StatusLog, transition: SteerTransition): NewStatusTransition {
  const last = log.lastOf(transition);
  return {
    tenantId: transition.tenantId,
    threadId: transition.threadId,
    toStatus: last?.toStatus ?? ThreadStatus.Running,
    trigger: StatusTrigger.Steer,
    actor: transition.actor,
    reason: transition.reason,
  };
}

/** The directive a recording replaced when nobody had claimed it: superseded, never delivered. */
export const supersededOf = (stored: PendingSteer | undefined): PendingSteer | undefined =>
  stored?.claimKey === undefined ? stored : undefined;

/**
 * What a claim of `steerId` by `claimKey` makes of the stored directive: the claim, and the directive to
 * store (unchanged on a replay); `undefined` when it is not the pending one or another call claimed it.
 */
export function claimedSteerOf(
  stored: PendingSteer | undefined,
  steerId: string,
  claimKey: string,
): SteerClaim | undefined {
  if (stored?.steerId !== steerId) return undefined;
  if (stored.claimKey === undefined) return { steer: { ...stored, claimKey }, isFirst: true };
  return stored.claimKey === claimKey ? { steer: stored, isFirst: false } : undefined;
}

const PendingSteerJson = z.strictObject({
  steerId: z.string(),
  maskedInstruction: z.string(),
  sealedInstruction: z.string().optional(),
  targetAgent: z.string().optional(),
  createdAt: z.string(),
  claimKey: z.string().optional(),
});

/** A stored directive read back from the JSON a row keeps: `StoreError.UnreadableRecord` for one this version did not write. */
export function pendingSteerOfJson(
  text: string | null,
  tree: ExecutionTree,
): PendingSteer | undefined {
  if (text === null) return undefined;
  const ids = { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId };
  return parsedStoredJson({ what: "pending steer", text, ids, schema: PendingSteerJson });
}
