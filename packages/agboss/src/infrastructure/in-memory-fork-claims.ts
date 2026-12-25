import { ForkSourceGoneError } from "../core/erasure-errors.js";
import type { ForkOrigin, ScopedTreePage } from "./execution-erasure.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { treeKeyOf, treeOfKey, type InMemoryDatabase } from "./in-memory-database.js";
import { assertStartable } from "./in-memory-start-blocks.js";
import { isInMemoryFenceCollected } from "./in-memory-erasure-reach.js";
import { keptInMemoryKeys, pageOfInMemoryTrees } from "./in-memory-erasure.js";

/** A live fork's link to its source in memory (#1621): what `sqlite-fork-claims.ts` does on a file, in the claim's one synchronous step. */

/** Refuses the claim of a fork whose source an erasure blocks, is erased, or is not known here any more. */
export function assertInMemoryForkable(
  database: InMemoryDatabase,
  fork: ExecutionTree,
  origin: ForkOrigin,
): void {
  const { tenantId } = fork;
  const { rootExecutionId, ownerId, threadId } = origin;
  const isKnownRoot =
    database.rootTenants.get(rootExecutionId) === tenantId &&
    database.executionIds.get(rootExecutionId) === rootExecutionId;
  if (!isKnownRoot || isInMemoryFenceCollected(database, { tenantId, rootExecutionId }))
    throw new ForkSourceGoneError();
  const claim = { executionId: fork.rootExecutionId, ownerId, threadId };
  assertStartable(database, { tenantId, rootExecutionId }, claim);
}

/** The fork's row names its source, whatever keys it has; the source's row gets the keys the claim knows it by where it has none. */
export function linkedToInMemorySource(
  database: InMemoryDatabase,
  { tenantId, rootExecutionId }: ExecutionTree,
  origin: ForkOrigin,
): void {
  const key = treeKeyOf(tenantId, rootExecutionId);
  const forkedFrom = origin.rootExecutionId;
  database.treeFences.set(key, { ...database.treeFences.get(key), forkedFrom });
  keptInMemoryKeys(database, { tenantId, rootExecutionId: forkedFrom }, origin);
}

/** A page of the live forks of a tree. */
export const forksInMemory = (
  database: InMemoryDatabase,
  source: ExecutionTree,
  page: { readonly after?: string | undefined; readonly limit: number },
): ScopedTreePage =>
  pageOfInMemoryTrees(
    [...database.treeFences].filter(
      ([key, row]) =>
        row.forkedFrom === source.rootExecutionId && treeOfKey(key).tenantId === source.tenantId,
    ),
    page,
  );

/** Whether a row of the tenant that is not erased names this tree as its source (#1621): an erasure reaches the fork through it. */
export function isForkedByLiving(database: InMemoryDatabase, key: string): boolean {
  const { tenantId, rootExecutionId } = treeOfKey(key);
  return [...database.treeFences].some(
    ([other, row]) =>
      row.forkedFrom === rootExecutionId &&
      row.erasedAt === undefined &&
      treeOfKey(other).tenantId === tenantId,
  );
}
