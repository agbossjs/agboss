import type { ThreadKey } from "./live-runs.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { ExecutionOperation } from "../core/observability.js";
import { keyTextRuleOf } from "../core/errors.js";
import { checkedTenantId } from "../flow/context/context-values.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import { type ThreadAccess } from "../run/thread.js";
import { NO_CALLER, operatorCallerOf } from "./operator-caller.js";
import type { CancelParts } from "./cancel-requests.js";
import { remoteCancel } from "./cancel-remote.js";
import { cancelTransitionOf } from "./cancel-marks.js";
import type { LiveRuns } from "./live-runs.js";
import { cancelledPaused, type CancelCommand } from "./cancel-paused.js";
import { maskedOperatorReason } from "./interrupt-requests.js";
import type { ExecutionRequest } from "./run-events.js";
import type { CancelOptions, CancelOutput } from "./types.js";

/** What `app.cancel` needs from its workflow's app (loaded on the first cancel). */
export interface CancelThreadParts extends CancelParts {
  readonly live: LiveRuns;
  /** Observes a refused request (`onExecutionRejected`) and rethrows it. */
  readonly admit: <T>(request: ExecutionRequest, checks: () => Promise<T>) => Promise<T>;
  /** Checks the tenant has the thread and the caller may touch it. */
  readonly known: (access: ThreadAccess) => Promise<void>;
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
  let caller = NO_CALLER;
  await parts.admit(request, () => {
    // #552: the tenant id and the thread id are a key's text, as at execute — refused, never echoed
    checkedTenantId(thread.tenantId);
    const rule = keyTextRuleOf(threadId);
    if (rule !== undefined) throw new ExecutionError.InvalidThreadId({ rule });
    caller = operatorCallerOf("CancelOptions", thread.tenantId, options); // #589, #1624
    return parts.known({
      ...thread,
      ownerId: caller.ownerId,
      ...(caller.anyOwner ? { anyOwner: true as const } : {}),
    });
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
  if (!(await markedTrees(parts, thread, transition, heldBy))) return { cancelled: false };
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
  return { cancelled: await remoteCancel(parts, thread, caller.audit, reason, ...bound) };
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
