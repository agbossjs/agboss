import { ExecutionError } from "../core/error-families/run-errors.js";
import { erasedWriteOf } from "../infrastructure/erasure-write.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../infrastructure/execution-lease.repository.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { treeKeyOf } from "../infrastructure/in-memory-database.js";
import { TreeGone } from "../infrastructure/tree-gone.js";
import type { Milliseconds } from "../units/index.js";
import { leaseReleases } from "./lease-releases.js";
import { confirmingRead } from "./lease-scope.js";

/** The lease of a tree and its erasure (#1689): no take, renewal or reclaim counts once the tree is marked erased. */

/** The outcome of one side of `besideMark`: a rejected promise has no `value`, only its `error`. */
interface Settled<T> {
  readonly value?: T;
  readonly error?: unknown;
  readonly isRejected: boolean;
}

const settled = <T>(work: Promise<T>): Promise<Settled<T>> =>
  work.then(
    (value) => ({ value, isRejected: false }),
    (error: unknown) => ({ error, isRejected: true }),
  );

/** What `ask` and the read of the tree's mark, sent beside it, came to. */
const besideMark = <T>(
  repository: Pick<ExecutionLeaseRepository, "treeGoneOf">,
  { tenantId, rootExecutionId }: ExecutionTree,
  ask: () => Promise<T>,
) =>
  Promise.all([
    settled(ask()),
    settled(
      confirmingRead(async () => repository.treeGoneOf({ tenantId, executionId: rootExecutionId })),
    ),
  ]);

/** A lease that is not used, back in the store: whoever waits for it here tries at once. */
export async function givenBack(
  repository: Pick<ExecutionLeaseRepository, "release">,
  tree: ExecutionTree,
  lease: ExecutionLease,
): Promise<void> {
  await repository.release(lease).catch((): undefined => undefined);
  leaseReleases.notify(treeKeyOf(tree.tenantId, tree.rootExecutionId));
}

/** What a take that does not wait gives: `undefined` of an erased tree too, whose lease is not free nor ever will be. */
export const freeNow = <T>(taking: Promise<T | undefined>): Promise<T | undefined> =>
  taking.catch((error: unknown) => {
    if (error instanceof ExecutionError.Erased) return undefined;
    throw error;
  });

/** Whether a lease whose tree's mark was not read goes back: never one that tells of a lost holder (#1850). */
const isLeftFree = (taken: ExecutionLease, gone: Settled<unknown>): boolean =>
  gone.isRejected && taken.takenOverFrom === undefined;

/**
 * A take of the tree's lease, unless the tree is erased (`ExecutionError.Erased`): whoever read its work before the mark and
 * asks after it would trust a whole lease from then on. A mark that cannot be read rejects. Either way a lease the store gave
 * is given back at once: nobody waits for one that no holder has. But one taken after a lost holder is left to run out when the
 * mark cannot be read (#1850): the store tells of the loss once, and given back it would hide it from the next take.
 */
export async function acquiredUnlessErased(
  repository: ExecutionLeaseRepository,
  tree: ExecutionTree,
  length: Milliseconds,
): Promise<ExecutionLease | undefined> {
  const [answer, gone] = await besideMark(repository, tree, () =>
    repository.acquire(tree.tenantId, tree.rootExecutionId, length),
  );
  const isErased = gone.value === TreeGone.Erased;
  const taken = answer.value;
  if (taken !== undefined && (isErased || isLeftFree(taken, gone)))
    await givenBack(repository, tree, taken);
  if (isErased) throw erasedWriteOf(tree, "the take of its lease");
  if (answer.isRejected) throw answer.error;
  if (taken !== undefined && gone.isRejected) throw gone.error;
  return taken;
}

/**
 * What `ask` — a renewal or a reclaim of `lease` — answers, unless the lease's tree is erased: over then (`undefined`). A
 * child's lease is keyed by the child's id, and its tree's mark is its root's (`treeGoneOf`). The mark is read beside the
 * request, one wait for both. The holder counts its trust from before either was sent, so a mark set after the read leaves it
 * one lease from the mark at most. A mark that cannot be read confirms nothing: the call rejects, as an unanswered request does.
 */
export async function unlessErased<T>(
  repository: Pick<ExecutionLeaseRepository, "treeGoneOf">,
  lease: ExecutionLease,
  ask: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const [answer, gone] = await besideMark(repository, lease, ask);
  if (gone.value === TreeGone.Erased) return undefined;
  if (answer.isRejected) throw answer.error;
  if (answer.value !== undefined && gone.isRejected) throw gone.error;
  return answer.value;
}
