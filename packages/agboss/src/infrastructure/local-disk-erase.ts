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

/** Whether the folder holds a file of an ended tree (#1689): one whose owner is an execution of the tree. */
export const localDiskProbing =
  (all: () => Promise<readonly FileMetadata[]>) =>
  async (tree: ProbedTree): Promise<boolean> => {
    const owners = new Set([tree.rootExecutionId, ...tree.executionIds]);
    return (await all()).some(
      (file) => file.tenantId === tree.tenantId && owners.has(file.ownerId),
    );
  };
