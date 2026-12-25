import type { FrameworkLog } from "../infrastructure/logger.js";
import { isHandedOver } from "./handed-over-error.js";
import { holdReasonOf } from "./hold-reason.js";
import { ExecutionLeaseLostError } from "./lease-lost.js";

/** The execution a write is of, and where its failure is told. */
interface KeptTree {
  readonly runId: string;
  readonly tenantId: string;
  readonly log?: Pick<FrameworkLog, "warn"> | undefined;
}

/**
 * `work` on a tree nobody may forget yet (#1843): it may owe the undo of a call, and a store that does not answer says nothing
 * of that. A failure of it ends no tree, for an ended one loses its keys and its checkpoint: the tree is handed over, and the
 * next take of its lease does the work again. A hold and a hand-over are passed on as they are.
 */
export async function keptForNext<TResult>(
  { runId, tenantId, log }: KeptTree,
  what: string,
  work: () => Promise<TResult>,
): Promise<TResult> {
  try {
    return await work();
  } catch (error) {
    if (isHandedOver(error) || holdReasonOf(error) !== undefined) throw error;
    const lost = new ExecutionLeaseLostError({ rootExecutionId: runId, cause: error });
    lost.message = `${what} of execution ${runId} could not be finished: this instance stops, the next take of the lease continues it`;
    log?.warn("execution.end-handed-over", `${lost.message} (${String(error)})`, {
      executionId: runId,
      tenantId,
    });
    throw lost;
  }
}
