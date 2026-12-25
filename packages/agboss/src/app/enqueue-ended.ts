import { ExecutionError } from "../core/error-families/run-errors.js";
import { StoreError } from "../core/error-families/store-errors.js";
import { duringChange } from "../core/made-change.js";
import { StoreOutcomeSource } from "../infrastructure/store-call-timeout.js";
import { TreeGone } from "../infrastructure/tree-gone.js";
import type { EnqueueParts } from "./enqueue-parts.js";

/** An accepted root, by its ids. */
interface AcceptedRoot {
  readonly tenantId: string;
  readonly executionId: string;
  readonly threadId: string;
}

const REPEATED = "Its work may have been done: enqueueing it again could be a second execution";

const factsOf = ({ executionId, threadId }: AcceptedRoot) => ({
  executionId,
  threadId,
  wasAccepted: true,
});

/** What became of an accepted root is not known: the look at its tree failed (`cause`), or found no mark any more. */
const unknownEnd = (root: AcceptedRoot, cause: unknown): StoreError.OutcomeUnknown =>
  duringChange(
    new StoreError.OutcomeUnknown({
      message: `root ${root.executionId} was accepted and a later write of it was refused; what became of it is unknown. ${REPEATED}`,
      store: "ExecutionLeaseRepository",
      operation: "treeGoneOf",
      source: StoreOutcomeSource.Framework,
      details: factsOf(root),
      cause,
    }),
  );

/** The root was accepted by an earlier save and is over, it ran or a cancel withdrew it first: what the queue's own `ended` says for certain (#1689). */
export const endedRefusal = (root: AcceptedRoot, cause?: Error): ExecutionError.AlreadyTerminal =>
  duringChange(
    new ExecutionError.AlreadyTerminal({
      message: `root ${root.executionId} was accepted and its execution has ended; its record may no longer be kept. ${REPEATED}`,
      details: factsOf(root),
      ...(cause === undefined ? {} : { cause }),
    }),
  );

/**
 * What `app.enqueue` answers once its root was accepted and a store refused a later write of it (#1689). The store refuses an
 * erased tree and one that ended and was collected alike (`ExecutionError.Erased`), and only the first was erased: a call that
 * stood still past the whole horizon, while its root ran, finds the second. `Erased` is given back for a tree known to be
 * erased, `AlreadyTerminal` for one known to be collected or being collected, `StoreError.OutcomeUnknown` where the tree says
 * neither: each of the last two tells the caller not to repeat it. All three are marked as thrown after a change (`duringChange`): the
 * root was in the queue, so nobody may be told that nothing was changed. Any other error is given back as it is.
 */
export async function refusalOfAccepted<TError>(
  parts: Pick<EnqueueParts, "treeGoneOf">,
  root: AcceptedRoot,
  error: TError,
): Promise<TError | ExecutionError.AlreadyTerminal | StoreError.OutcomeUnknown> {
  if (!(error instanceof ExecutionError.Erased)) return error;
  const { tenantId, executionId } = root;
  let gone: TreeGone | undefined;
  try {
    gone = await parts.treeGoneOf({ tenantId, executionId });
  } catch (failure) {
    return unknownEnd(root, failure);
  }
  if (gone === undefined) return unknownEnd(root, error);
  if (gone === TreeGone.Erased) return duringChange(error);
  return endedRefusal(root, error);
}
