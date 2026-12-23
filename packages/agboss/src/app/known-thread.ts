import { ExecutionError } from "../core/error-families/run-errors.js";
import type { RootExecutionQueueRepository } from "../infrastructure/root-execution-queue.repository.js";
import { checkThreadAccess, type ThreadAccess } from "../run/thread.js";
import type { AppDeps } from "./app-deps.js";
import { ensuredThread } from "./queued-record.js";

/** Whether `error` says that the caller may not use the thread: it is not there for this workflow, or it is another owner's. */
const isNoAccess = (error: unknown): boolean =>
  error instanceof ExecutionError.UnknownThread ||
  error instanceof ExecutionError.ThreadOwnerMismatch;

/**
 * The check of `app.cancel` and its sisters that the caller may touch the thread (`checkThreadAccess`). A thread the store does
 * not know may still have a root in the durable queue (#1609): its `app.enqueue` with a business key was refused, or died, between
 * the row and the thread. The caller's own such root — of this workflow, of this owner — is known by its row: the missing thread
 * is written, as the worker that claims the row would, and the access is checked **again**, on the thread that is there then:
 * another owner or another workflow may have created it meanwhile. Every refusal on this path is the first one,
 * `ExecutionError.UnknownThread`: the caller does not learn that somebody else has a root, or by now a thread, under the id.
 */
export const knownThreadOf =
  (deps: AppDeps, rootQueue: Pick<RootExecutionQueueRepository, "findOpenByThread">) =>
  async (access: ThreadAccess): Promise<void> => {
    const workflow = deps.config.name;
    try {
      await checkThreadAccess(deps.turns, workflow, access);
    } catch (unknown) {
      if (!(unknown instanceof ExecutionError.UnknownThread)) throw unknown;
      const { tenantId, threadId, ownerId, anyOwner } = access;
      const roots = { tenantId, threadId, workflow, ownerId, anyOwner };
      const [own] = await rootQueue.findOpenByThread(roots);
      if (own === undefined) throw unknown;
      try {
        await ensuredThread(deps, own).catch((error: unknown) => {
          // an operator reaches the thread whoever's it became: the check below decides
          if (!isNoAccess(error)) throw error;
        });
        await checkThreadAccess(deps.turns, workflow, access);
      } catch (error) {
        throw isNoAccess(error) ? unknown : error;
      }
    }
  };
