import type { NewThreadAccess } from "../run/thread.js";
import type { TreeControl } from "./tree-control.js";

/**
 * A thread minted just now (#1471): once it exists, its keys go on the tree's fence row — the claim of
 * the root's id again, with the owner and the thread — before the run moves, so an erasure of the thread
 * or the owner finds the tree. A thread the caller named was in the claim already. The thread is created for that root: a
 * start that goes on after its tree was erased is refused by the store, in the write itself, and brings no thread back.
 */
export const threadBoundTo =
  (
    newThread: (access: NewThreadAccess) => Promise<string>,
    byId: () => Pick<TreeControl, "reservedIds">,
  ) =>
  async (access: NewThreadAccess, executionId: string): Promise<string> => {
    const threadId = await newThread({ ...access, rootExecutionId: executionId });
    if (access.threadId === undefined)
      await byId().reservedIds.claim({
        executionId,
        tenantId: access.tenantId,
        ownerId: access.ownerId,
        threadId,
      });
    return threadId;
  };
