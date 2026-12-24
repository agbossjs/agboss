import { inMemoryProbing } from "./in-memory-tree-probe.js";
import { ErasureKind, type ErasureTarget, type StoreErasure } from "./execution-erasure.js";
import type { DataMap } from "./data-map.js";
import { FILE_DATA_MAP } from "./service-data-maps.js";
import { fileConflict } from "../files/file-errors.js";
import { Injectable } from "../components/decorators.js";
import {
  FileRepository,
  isSameFile,
  isFileExpired,
  orphanOwnersOf,
  metadataOf,
  type FileKey,
  type FileMetadata,
  type FileOwner,
  type FileOrphanSweep,
  type FileOwnerCompletion,
  type FileSweep,
  type NewFile,
} from "./file.repository.js";
import type { StoreDescriptor } from "./execution-lease.repository.js";
import { IN_MEMORY_DATABASE, type InMemoryDatabase } from "./in-memory-database.js";

const rowOf = (key: FileKey): string => `${key.tenantId}\u0000${key.fileId}`;
const ownerRowOf = (owner: FileOwner): string => `${owner.tenantId}\u0000${owner.ownerId}`;

/**
 * The files in this instance's memory (#859), a copy of each in and out: lost on restart, never seen
 * by another instance — `[a2a.file-store-not-shared]` when leases are shared and files are large.
 */
@Injectable({ deps: [IN_MEMORY_DATABASE] })
export class InMemoryFileRepository extends FileRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = FILE_DATA_MAP;

  static override readonly store: StoreDescriptor = { backend: "in-memory" };

  /**
   * @internal The container injects the instance's in-memory database: left out of the declarations.
   */
  constructor(private readonly database: InMemoryDatabase) {
    super();
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  save(file: NewFile): Promise<void> {
    const files = this.database.a2aFiles;
    const kept = files.get(rowOf(file));
    if (kept !== undefined)
      return isSameFile(kept, file)
        ? Promise.resolve()
        : Promise.reject(fileConflict({ fileId: file.fileId }));
    files.set(rowOf(file), { ...metadataOf(file), bytes: Uint8Array.from(file.bytes) });
    return Promise.resolve();
  }

  findBytes(key: FileKey): Promise<Uint8Array | undefined> {
    const kept = this.database.a2aFiles.get(rowOf(key));
    return Promise.resolve(kept === undefined ? undefined : Uint8Array.from(kept.bytes));
  }

  findMetadata(key: FileKey): Promise<FileMetadata | undefined> {
    const kept = this.database.a2aFiles.get(rowOf(key));
    return Promise.resolve(kept === undefined ? undefined : metadataOf(kept));
  }

  markOwnerCompleted(completion: FileOwnerCompletion): Promise<void> {
    const row = ownerRowOf(completion);
    const { fileCompletions } = this.database;
    // the first moment is kept: a tree ended again is not a later end
    if (!fileCompletions.has(row))
      fileCompletions.set(row, { ...completion, completedAt: new Date(completion.completedAt) });
    return Promise.resolve();
  }

  deleteExpired(sweep: FileSweep): Promise<number> {
    const { a2aFiles, fileCompletions } = this.database;
    let removed = 0;
    for (const [row, completion] of [...fileCompletions]) {
      const owned = [...a2aFiles].filter(
        ([, file]) => file.tenantId === completion.tenantId && file.ownerId === completion.ownerId,
      );
      for (const [key, file] of owned)
        if (isFileExpired(file, completion, sweep)) {
          a2aFiles.delete(key);
          removed += 1;
        }
      // the mark goes with the owner's last file
      if (owned.every(([key]) => !a2aFiles.has(key))) fileCompletions.delete(row);
    }
    return Promise.resolve(removed);
  }

  async deleteOrphans(sweep: FileOrphanSweep): Promise<number> {
    const { a2aFiles, fileCompletions } = this.database;
    const orphans = await orphanOwnersOf(
      a2aFiles.values(),
      (owner) => fileCompletions.has(ownerRowOf(owner)),
      sweep,
    );
    let removed = 0;
    for (const owner of orphans)
      for (const [key, file] of [...a2aFiles])
        if (file.tenantId === owner.tenantId && file.ownerId === owner.ownerId) {
          a2aFiles.delete(key);
          removed += 1;
        }
    return removed;
  }

  deleteByOwner(owner: FileOwner): Promise<void> {
    const files = this.database.a2aFiles;
    for (const [row, file] of files)
      if (file.tenantId === owner.tenantId && file.ownerId === owner.ownerId) files.delete(row);
    this.database.fileCompletions.delete(ownerRowOf(owner));
    return Promise.resolve();
  }

  deleteFile(file: FileKey & FileOwner): Promise<void> {
    const files = this.database.a2aFiles;
    if (files.get(rowOf(file))?.ownerId === file.ownerId) files.delete(rowOf(file));
    return Promise.resolve();
  }

  /** Whether the store holds a file of an ended tree (#1689): one whose owner is an execution of the tree. */
  readonly holdsDataOf = inMemoryProbing(
    () => this.database,
    (database) =>
      [...database.a2aFiles.values()].map((file) => ({
        tenantId: file.tenantId,
        executionId: file.ownerId,
      })),
  );

  /**
   * Executes the data map's erasure for the scope (#1471, ADR-0037): the files of its trees, by their owner —
   * the roots the erasure names, as every file store reads them (#1400) — and the completion marks of the erased
   * owners, or of the whole tenant (an owner that completed with no file has a mark and no file).
   */
  async eraseData(target: ErasureTarget): Promise<StoreErasure> {
    const { scope } = target;
    const { a2aFiles, fileCompletions } = this.database;
    const isTenant = scope.kind === ErasureKind.Tenant;
    const owners = new Set(isTenant ? [] : (await target.keys()).roots);
    const isErased = (owner: FileOwner): boolean =>
      owner.tenantId === scope.tenantId && (isTenant || owners.has(owner.ownerId));
    let count = 0;
    for (const [row, file] of [...a2aFiles])
      if (isErased(file)) {
        a2aFiles.delete(row);
        count += 1;
      }
    for (const [row, completion] of [...fileCompletions])
      if (isErased(completion)) fileCompletions.delete(row);
    return { erased: { files: count }, tombstoned: {}, cleared: {}, notSelected: [] };
  }
}
