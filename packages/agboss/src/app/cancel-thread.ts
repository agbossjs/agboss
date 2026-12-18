import type { ThreadKey } from "./live-runs.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { ExecutionOperation } from "../core/observability.js";
import { keyTextRuleOf } from "../core/errors.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import { type ThreadAccess } from "../run/thread.js";
import { operatorCallerOf } from "./operator-caller.js";
import type { CancelParts } from "./cancel-requests.js";
import { remoteCancel } from "./cancel-remote.js";
import { cancelTransitionOf } from "./cancel-marks.js";
import type { LiveRuns } from "./live-runs.js";
import { cancelledPaused, type CancelCommand } from "./cancel-paused.js";
import { maskedOperatorReason } from "./interrupt-requests.js";
import type { ExecutionRequest } from "./run-events.js";
import type { WorkflowDepsParts } from "./app-deps.js";
import type { CancelOptions, CancelOutput } from "./types.js";
import { interruptedQueued, type QueuedInterruptParts } from "./cancel-queued.js";
import { markedOnly } from "./cancel-marked.js";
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
  const { live, paused } = parts;
  const thread = { tenantId: options.tenantId ?? DEFAULT_TENANT_ID, threadId };
  const request = { operation: ExecutionOperation.Cancel, ...thread };
  const caller = await parts.admit(request, async () => {
    // #552: the tenant id and the thread id are a key's text, as at execute — refused, never echoed
    const rule = keyTextRuleOf(threadId);
    if (rule !== undefined) throw new ExecutionError.InvalidThreadId({ rule });
    const operator = operatorCallerOf("CancelOptions", thread.tenantId, options); // #589, #1624
    await parts.known({
      ...thread,
      ownerId: operator.ownerId,
      ...(operator.anyOwner ? { anyOwner: true as const } : {}),
    });
    return operator;
  });
  // the reason is kept by the tree (history, mark, key): masked by the workflow's PII policy
  const reason = await maskedOperatorReason(parts.deps, options.reason);
  // #909: the cancel is durable — fencing every instance — before the run here is aborted; a
  // failed write rejects the cancel, nothing aborted (a retry is idempotent)
  const transition = cancelTransitionOf(thread, {
    ownerId: caller.audit ?? null,
    reason,
  });
  const { heldBy } = options;
  // the queue's roots first (#1614), and for an ingress — which holds no lease — the request alone
  const early = await cancelledWithoutLease(parts, thread, { ...options, reason });
  if (early.isDone) return { cancelled: early.cancelled };
  const isQueued = early.cancelled;
  if (!(await markedTrees(parts, thread, transition, heldBy))) return { cancelled: isQueued };
  const running = live.abort(thread);
  // a running resume completes its own Turn when the abort stops it
  if (running) {
    await paused.drop(thread);
    return { cancelled: true };
  }
  // paused (its run in the shared store): withdrawn, undone (#340), cancelled — after the undo
  if (
    await cancelledPaused(parts, thread, heldBy?.rootExecutionId, {
      ...options,
      ownerId: caller.audit,
      reason,
    })
  )
    return { cancelled: true };
  const bound = heldBy === undefined ? [] : ([heldBy] as const);
  return {
    cancelled: (await remoteCancel(parts, thread, caller.audit, reason, ...bound)) || isQueued,
  };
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
 * What a cancel does before it touches a tree this instance moves (#1614): the thread's queued roots withdrawn or asked
 * (not for a cancel bound to a hold); and, on an `Ingress` instance — no lease, no undo here — the request written on
 * its running and paused roots, which a worker ends: `isDone` then. `cancelled`: a root was reached.
 */
async function cancelledWithoutLease(
  parts: CancelThreadParts,
  thread: ThreadKey,
  command: CancelCommand,
): Promise<{ readonly isDone: boolean; readonly cancelled: boolean }> {
  const queued =
    command.heldBy === undefined
      ? await interruptedQueued(parts, thread, command)
      : { withdrawn: 0, requested: 0 };
  const isQueued = queued.withdrawn + queued.requested > 0;
  if (runsForeground(parts.role ?? DEFAULT_EXECUTION_ROLE))
    return { isDone: false, cancelled: isQueued };
  return { isDone: true, cancelled: (await markedOnly(parts, thread, command)) || isQueued };
}

/** What `app.cancel` and its sisters take of a workflow's app: its parts, the durable root queue and the instance's role (#1614). */
export const cancelPartsOf = (
  base: Omit<CancelThreadParts, "rootQueue" | "role">,
  parts: Pick<WorkflowDepsParts, "infrastructure" | "ownBuild">,
): CancelThreadParts => ({
  ...base,
  rootQueue: parts.infrastructure.rootQueue,
  role: parts.ownBuild?.sources.role,
});
