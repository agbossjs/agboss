import { ErasureKind, type ErasureTarget, type StoreErasure } from "./execution-erasure.js";
import type { FileMetadata, FileOwner } from "./file.repository.js";
import type { ProbedTree } from "./tree-data-probe.js";

/**
 * The erasure and the tree-data probe of the local-disk file store (#1471, #1689), over its listing of every file: a file
 * is owned by its root execution (or an attempt of it), so a scope's trees and a tree's executions select its files.
 */

/** The data map's erasure: a tenant's files whole, else those of the scope's trees. */
export const localDiskErasing =
  (
    all: () => Promise<readonly FileMetadata[]>,
    deleteByOwner: (owner: FileOwner) => Promise<void>,
  ) =>
  async (target: ErasureTarget): Promise<StoreErasure> => {
    const { scope } = target;
    const roots =
      scope.kind === ErasureKind.Tenant ? undefined : new Set((await target.keys()).roots);
    const mine = (await all()).filter(
      (file) =>
        file.tenantId === scope.tenantId && (roots === undefined || roots.has(file.ownerId)),
    );
    for (const ownerId of new Set(mine.map((file) => file.ownerId)))
      await deleteByOwner({ tenantId: scope.tenantId, ownerId });
    return { erased: { files: mine.length }, tombstoned: {}, cleared: {}, notSelected: [] };
  };

/** An execution of a tenant as one text: what a file's owner and a tree's executions are compared by. */
const ownerKeyOf = (tenantId: string, ownerId: string): string => `${tenantId}\u0000${ownerId}`;

/**
 * For each ended tree (#1689), whether the folder holds a file of it: one whose owner is an execution of the tree. The
 * files of the trees' tenants are read once for the whole page, after the call.
 */
export const localDiskProbing =
  (of: (tenants: ReadonlySet<string>) => Promise<readonly FileMetadata[]>) =>
  async (trees: readonly ProbedTree[]): Promise<readonly boolean[]> => {
    const files = await of(new Set(trees.map(({ tenantId }) => tenantId)));
    const owners = new Set(files.map((file) => ownerKeyOf(file.tenantId, file.ownerId)));
    return trees.map(({ tenantId, rootExecutionId, executionIds }) =>
      [rootExecutionId, ...executionIds].some((id) => owners.has(ownerKeyOf(tenantId, id))),
    );
  };
