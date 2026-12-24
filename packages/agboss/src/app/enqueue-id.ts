import { ExecutionError } from "../core/error-families/run-errors.js";
import type { EnqueueParts } from "./enqueue-parts.js";
import type { EnqueueOptions } from "./enqueue-types.js";
import { reservedExecutionIdOf } from "./tree-control.js";

/** The id of a root about to be queued, and whether a transport reserved it. */
export interface RootId {
  readonly executionId: string;
  /** Another call may be queueing this very root: what this call offloaded or refuses is not its alone to undo. */
  readonly isReserved: boolean;
}

/**
 * The root's id, kept before anything of it is written (#591). An id a transport reserved (an A2A task's, #807) that is kept
 * already is this root's own: the accept that kept it stopped before the root's row or its record, or is still on its way there
 * (#1609). The queue saves a root once by its id, so the call goes on and queues it — whichever of the two is first — unless the
 * root has its record: it is queued, and the call is refused as a duplicate. An id kept to fence a task that is over is told
 * from it by the cancel mark written with the fence (`claimedUnstarted`): a worker ends the root before its first step.
 */
export async function claimedRootId(
  parts: EnqueueParts,
  call: EnqueueOptions,
  tenantId: string,
  threadId: string,
): Promise<RootId> {
  const reserved = reservedExecutionIdOf(call);
  try {
    const executionId = await parts.newRunId({ ...call }, tenantId, threadId);
    return { executionId, isReserved: reserved !== undefined };
  } catch (error) {
    if (reserved === undefined || !(error instanceof ExecutionError.DuplicateExecutionId))
      throw error;
    if ((await parts.deps.turns.findByTenantIdAndRunId(tenantId, reserved)) !== undefined)
      throw error;
    return { executionId: reserved, isReserved: true };
  }
}
