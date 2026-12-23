import { ExecutionError } from "../core/error-families/run-errors.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import { checkThreadAccess, notTheOwner, type ThreadAccess } from "../run/thread.js";
import type { AppDeps } from "./app-deps.js";
import { ensuredThread } from "./queued-record.js";

/**
 * The check of `app.cancel` and its sisters that the caller may touch the thread (`checkThreadAccess`). A thread the store does
 * not know may still have a root in the durable queue (#1609): its `app.enqueue` with a business key was refused, or died, between
 * the row and the thread. The caller's own such root is known by its row: the missing thread is written, as the worker that
 * claims the row would, and the call goes on; another owner's is refused as its thread would be.
 */
export const knownThreadOf =
  (deps: AppDeps, rootQueue: Pick<RootExecutionQueueRepository, "findOpenByThread">) =>
  async (access: ThreadAccess): Promise<void> => {
    try {
      await checkThreadAccess(deps.turns, deps.config.name, access);
    } catch (error) {
      if (!(error instanceof ExecutionError.UnknownThread)) throw error;
      const { tenantId, threadId, ownerId } = access;
      const open = (await rootQueue.findOpenByThread(tenantId, threadId)).filter(
        (row) => row.workflow === deps.config.name,
      );
      if (open.length === 0) throw error;
      const own = open.find((row) => access.anyOwner === true || row.ownerId === ownerId);
      if (own === undefined) throw notTheOwner(threadId);
      await ensuredThread(deps, own);
    }
  };
