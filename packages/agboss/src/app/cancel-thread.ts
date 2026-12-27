import type { ThreadKey } from "./live-runs.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { withinChange } from "../core/made-change.js";
import { ExecutionOperation } from "../core/observability.js";
import { keyTextRuleOf } from "../core/errors.js";
import { namedTenantId } from "../flow/context/tenant-context.js";
import { type ThreadAccess } from "../run/thread.js";
import { accessOf, operatorCallerOf } from "./operator-caller.js";
import type { CancelParts } from "./cancel-requests.js";
import { remoteCancel } from "./cancel-remote.js";
import { cancelTransitionOf } from "./cancel-marks.js";
import { CancelBound } from "./cancel-bound.js";
import type { LiveRuns } from "./live-runs.js";
import { cancelledPaused, type CancelCommand } from "./cancel-paused.js";
import { maskedOperatorReason } from "./interrupt-requests.js";
import type { ExecutionRequest } from "./run-events.js";
import type { CancelOptions, CancelOutput } from "./types.js";
import type { QueuedInterruptParts } from "./cancel-queued.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { DEFAULT_EXECUTION_ROLE, runsForeground, type ExecutionRole } from "./execution-role.js";

/** What `app.cancel` needs from its workflow's app (loaded on the first cancel). */
export interface CancelThreadParts extends CancelParts, Pick<QueuedInterruptParts, "rootQueue"> {
  readonly live: LiveRuns;
  /** Observes a refused request (`onExecutionRejected`) and rethrows it. */
  readonly admit: <T>(request: ExecutionRequest, checks: () => Promise<T>) => Promise<T>;
  /** Checks the tenant has the thread and the caller may touch it. */
  readonly known: (access: ThreadAccess) => Promise<void>;
  /** The instance's execution role (#1614); `All` when absent. */
  readonly role?: ExecutionRole | undefined;
}

/**
 * `app.cancel(threadId, { tenantId, ownerId })`: the thread's run on this instance is aborted, its
 * paused run dropped (its pauses withdrawn); else its execution running on another instance gets a
 * cancel request (#360). Another tenant's thread does not exist for the caller (#261).
 */
export async function cancelThread(
  parts: CancelThreadParts,
  threadId: string,
  options: CancelOptions & Pick<CancelCommand, "heldBy">,
): Promise<CancelOutput> {
  const thread = { tenantId: namedTenantId(options.tenantId), threadId };
  const request = { operation: ExecutionOperation.Cancel, ...thread };
  const caller = await parts.admit(request, async () => {
    // #552: the tenant id and the thread id are a key's text, as at execute — refused, never echoed
    const rule = keyTextRuleOf(threadId);
    if (rule !== undefined) throw new ExecutionError.InvalidThreadId({ rule });
    const operator = operatorCallerOf("CancelOptions", thread.tenantId, options); // #589, #1624
    await parts.known(accessOf(thread, operator));
    return operator;
  });
  // the reason is kept by the tree (history, mark, key): masked by the workflow's PII policy
  const reason = await maskedOperatorReason(parts.deps, thread.tenantId, options.reason);
  // #909: the cancel is durable — fencing every instance — before the run here is aborted; a
  // failed write rejects the cancel, nothing aborted (a retry is idempotent)
  const transition = cancelTransitionOf(thread, {
    ownerId: caller.audit ?? null,
    reason,
  });
  const bound = new CancelBound(parts);
  const command = { ...options, ownerId: caller.audit, reason, bound };
  // what fails from here on may have marked a tree already
  return withinChange(() =>
    cancelledEverywhere(parts, thread, { transition, command, access: accessOf(thread, caller) }),
  );
}

/** The thread's trees and its queued roots cancelled, as far as this instance's role reaches. */
async function cancelledEverywhere(
  parts: CancelThreadParts,
  thread: ThreadKey,
  call: TreeCancel & { readonly access: ThreadAccess },
): Promise<CancelOutput> {
  const { access, command } = call;
  const { bound } = command;
  // an ingress holds no lease and runs no undo (#1614): its queued roots are settled, the request written on the rest
  if (!runsForeground(parts.role ?? DEFAULT_EXECUTION_ROLE)) {
    const queued = await queuedCancelled(parts, access, command);
    const { markedOnly } = await lazyLoad(import("./cancel-marked.js"));
    const isMarked = await markedOnly(parts, thread, command);
    if (isMarked) bound.leave();
    return outputOf(isMarked || queued, bound);
  }
  // the thread's trees and its queued roots (#1614) are two stores' business: asked together, so a cancel answers when it did before the queue
  const [isTreeCancelled, isQueued] = await Promise.all([
    cancelledTrees(parts, thread, call),
    queuedCancelled(parts, access, command),
  ]);
  return outputOf(isTreeCancelled || isQueued, bound);
}

/** The answer: a tree that was left and then was no cancel's to end owes nobody an undo. */
const outputOf = (cancelled: boolean, bound: CancelBound): CancelOutput => ({
  cancelled,
  isUndoPending: cancelled && bound.isPending,
});

/** A cancel as it is written: its history row and its command. */
interface TreeCancel {
  readonly transition: ReturnType<typeof cancelTransitionOf>;
  readonly command: CancelCommand & { readonly bound: CancelBound };
}

/** The trees of the thread this instance moves or can reach: marked, aborted, ended when paused, or asked of their holder elsewhere. */
async function cancelledTrees(
  parts: CancelThreadParts,
  thread: ThreadKey,
  call: TreeCancel,
): Promise<boolean> {
  const { live, paused } = parts;
  const { transition, command } = call;
  const { heldBy } = command;
  if (!(await markedTrees(parts, thread, transition, heldBy))) return false;
  const running = live.abort(thread, command.reason);
  // a running resume completes its own Turn when the abort stops it
  if (running) {
    command.bound.leave();
    await paused.drop(thread);
    return true;
  }
  // paused (its run in the shared store): withdrawn, undone (#340), cancelled — after the undo
  if (await cancelledPaused(parts, thread, heldBy?.rootExecutionId, command)) return true;
  return remoteCancel(parts, thread, command);
}

/**
 * Marks the thread's live trees (#909) — or, bound to a hold (#1552), only the held root, and only while it is held so:
 * `false` when the lease store refused that bound mark, nothing changed.
 */
async function markedTrees(
  parts: CancelThreadParts,
  thread: ThreadKey,
  transition: ReturnType<typeof cancelTransitionOf>,
  heldBy: CancelCommand["heldBy"],
): Promise<boolean> {
  for (const tree of parts.live.treesOf(thread)) {
    if (heldBy === undefined) await parts.leases.requestCancel(tree, transition);
    else if (tree.rootExecutionId !== heldBy.rootExecutionId) continue;
    else if (
      !(await parts.leases.requestCancel(tree, transition, { expectedHoldEpoch: heldBy.holdEpoch }))
    )
      return false;
  }
  return true;
}

/**
 * The caller's queued roots of the thread (#1614) withdrawn, or — one a worker claimed — asked to end (not for a cancel bound to a hold):
 * `true` when a root was reached.
 */
async function queuedCancelled(
  parts: CancelThreadParts,
  access: ThreadAccess,
  command: TreeCancel["command"],
): Promise<boolean> {
  if (command.heldBy !== undefined) return false;
  // loaded when the queue is looked at, after the trees' marks: a cancel reaches them as fast as it did before the queue (#1614)
  const { interruptedQueued } = await lazyLoad(import("./cancel-queued.js"));
  const queued = await interruptedQueued(parts, access, command);
  if (queued.requested > 0) command.bound.leave();
  return queued.withdrawn + queued.requested > 0;
}
