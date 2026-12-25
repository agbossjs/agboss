import { ExecutionError } from "../core/error-families/run-errors.js";
import type { Clock } from "../infrastructure/clock.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import { isThreadRefusal } from "../run/thread.js";
import type { AppDeps } from "./app-deps.js";
import type { CancelParts } from "./cancel-requests.js";
import { ensuredThread } from "./queued-record.js";

/**
 * A root whose row the durable queue may hold and which must never run (#1609): the durable cancel mark on its tree, which a
 * worker reads before the first step, and — once the mark is there — its business key given back.
 */

/** What refusing a root takes: where its mark is written, the queue that holds its key. */
export interface RefusedRootParts {
  readonly deps: AppDeps;
  readonly clock: Clock;
  readonly cancel: Pick<CancelParts, "leases" | "trees">;
  readonly rootQueue: Pick<RootExecutionQueueRepository, "releaseKey">;
}

/** What names a root of the queue. */
interface NamedRoot {
  readonly tenantId: string;
  readonly executionId: string;
}

/** The durable cancel mark of a refused root, or its tree erased; `false`, logged, when it could not be written: a worker may still run it. */
export async function isMarkedRefused(
  parts: Omit<RefusedRootParts, "rootQueue">,
  root: NamedRoot,
): Promise<boolean> {
  const { tenantId, executionId } = root;
  try {
    const { writeCancelRequest } = await lazyLoad(import("./cancel-requests.js"));
    await writeCancelRequest(
      parts.cancel,
      { tenantId, rootExecutionId: executionId },
      { requestedAt: parts.clock.now().toISOString(), ownerId: null },
    );
    return true;
  } catch (failure) {
    // an erased tree takes no mark and needs none: no worker runs its root
    if (failure instanceof ExecutionError.Erased) return true;
    parts.deps.log.warn(
      "root-queue.enqueue-unmarked",
      `refused root ${executionId} could not be marked cancelled, a worker may run it: ${String(failure)}`,
      { executionId, tenantId },
    );
    return false;
  }
}

/**
 * The business key of a root that can never run given back, so the caller's retry on a thread of its own queues a new root. The
 * mark goes first: the other owner's thread may be gone by the time a worker looks, and two roots of one key would run. A key
 * that cannot be released stays used, logged: the retry is `IdempotencyError.KeyConflict`, never a second run. A tree the
 * retention collected takes no mark either, and its key would be given back: it does not come this far, `createThread` refuses a
 * collected tree before it compares the owners.
 */
export async function releasedKeyOf(parts: RefusedRootParts, root: NamedRoot): Promise<void> {
  const { tenantId, executionId } = root;
  if (!(await isMarkedRefused(parts, root))) return;
  try {
    await parts.rootQueue.releaseKey(tenantId, executionId);
  } catch (failure) {
    parts.deps.log.warn(
      "root-queue.key-kept",
      `refused root ${executionId} keeps its business key until it runs out: ${String(failure)}`,
      { executionId, tenantId },
    );
  }
}

/** The thread of a root the queue holds (`ensuredThread`); another owner's or another workflow's refuses the root for ever, its key released. */
export async function ensuredThreadOf(
  parts: RefusedRootParts,
  root: Parameters<typeof ensuredThread>[1],
): Promise<void> {
  try {
    await ensuredThread(parts.deps, root);
  } catch (error) {
    if (isThreadRefusal(error)) await releasedKeyOf(parts, root);
    throw error;
  }
}
