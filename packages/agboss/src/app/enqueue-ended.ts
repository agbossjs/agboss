import { ExecutionError } from "../core/error-families/run-errors.js";
import { TreeGone } from "../infrastructure/tree-gone.js";
import type { EnqueueParts } from "./enqueue-parts.js";

/**
 * What `app.enqueue` answers once its root was accepted and a store refused a later write of it (#1689). The store refuses an
 * erased tree and one that ended and was collected alike (`ExecutionError.Erased`), and only the first was erased: a call that
 * stood still past the whole horizon, while its root ran, finds the second. Its caller learns that the root was accepted and that
 * a repeat would be a second execution; any other error is given back as it is.
 */
export async function refusalOfAccepted<TError>(
  parts: Pick<EnqueueParts, "treeGoneOf">,
  root: { readonly tenantId: string; readonly executionId: string; readonly threadId: string },
  error: TError,
): Promise<TError | ExecutionError.AlreadyTerminal> {
  if (!(error instanceof ExecutionError.Erased)) return error;
  const { tenantId, executionId, threadId } = root;
  const gone = await parts.treeGoneOf({ tenantId, executionId }).catch(() => undefined);
  if (gone === undefined || gone === TreeGone.Erased) return error;
  return new ExecutionError.AlreadyTerminal({
    message:
      `root ${executionId} was accepted and its execution has ended; its record is no longer kept. ` +
      "Its work may have been done: enqueueing it again would be a second execution",
    details: { executionId, threadId, wasAccepted: true },
    cause: error,
  });
}
