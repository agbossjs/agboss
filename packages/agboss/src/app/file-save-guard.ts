import { erasedWriteOf } from "../infrastructure/erasure-write.js";
import { TreeGone } from "../infrastructure/tree-gone.js";
import type { ExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import type { FileRepository, NewFile } from "../infrastructure/file.repository.js";

/**
 * A file saved for a tree that is over (#1689 re-review). A file store takes no lease and shares no transaction with the
 * lease store, so it cannot refuse the write inside it as the other payload stores do. The save looks after its own write
 * instead: the erasure and the GC of fence rows mark the tree first and look for its files second, so either they find this
 * file, or this read finds their mark — then the file is removed again and the caller gets `ExecutionError.Erased`.
 */
export async function guardedSave(
  leases: Pick<ExecutionLeaseRepository, "treeGoneOf">,
  files: Pick<FileRepository, "findMetadata" | "deleteFile">,
  file: NewFile,
  save: () => unknown,
): Promise<void> {
  await save();
  const { tenantId, ownerId } = file;
  const gone = await leases.treeGoneOf({ tenantId, executionId: ownerId });
  if (gone === undefined) return;
  // while the stores are still asked, one that was kept before this save holds the tree: it stays, its row with it
  if (gone !== TreeGone.Collecting || (await isOfThisSave(files, file)))
    await files.deleteFile(file);
  throw erasedWriteOf({ tenantId, rootExecutionId: ownerId }, "saveFile");
}

const isOfThisSave = async (
  files: Pick<FileRepository, "findMetadata">,
  file: NewFile,
): Promise<boolean> =>
  (await files.findMetadata(file))?.createdAt.getTime() === file.createdAt.getTime();
