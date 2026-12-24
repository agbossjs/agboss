import {
  FileRepository,
  metadataOf,
  type FileKey,
  type FileMetadata,
  type FileOwner,
  type NewFile,
} from "../infrastructure/file.repository.js";

/**
 * The file store of a dry run that reads through (#1620, ADR-0046): a file a dry run saves lives in
 * memory and is dropped with the run; production's files are read, never written.
 */

/** The files a dry run saved, in memory, by key. */
class InMemoryFileRepository {
  readonly #files = new Map<string, NewFile>();

  save(file: NewFile): Promise<void> {
    this.#files.set(`${file.tenantId}\u0000${file.fileId}`, file);
    return Promise.resolve();
  }

  #at(key: FileKey): NewFile | undefined {
    return this.#files.get(`${key.tenantId}\u0000${key.fileId}`);
  }

  findBytes(key: FileKey): Promise<Uint8Array | undefined> {
    return Promise.resolve(this.#at(key)?.bytes);
  }

  findMetadata(key: FileKey): Promise<FileMetadata | undefined> {
    const file = this.#at(key);
    if (file === undefined) return Promise.resolve(undefined);
    return Promise.resolve(metadataOf(file));
  }

  markOwnerCompleted(): Promise<void> {
    return Promise.resolve();
  }

  deleteExpired(): Promise<number> {
    return Promise.resolve(0);
  }

  deleteOrphans(): Promise<number> {
    return Promise.resolve(0);
  }

  deleteByOwner(owner: FileOwner): Promise<void> {
    for (const [key, file] of this.#files)
      if (file.tenantId === owner.tenantId && file.ownerId === owner.ownerId)
        this.#files.delete(key);
    return Promise.resolve();
  }

  deleteFile(file: FileKey & FileOwner): Promise<void> {
    if (this.#at(file)?.ownerId === file.ownerId)
      this.#files.delete(`${file.tenantId}\u0000${file.fileId}`);
    return Promise.resolve();
  }
}

/**
 * `FileRepository` for a dry run (#1620): a file the run saves stays in memory; one production holds
 * is read as it is. No sweep, no deletion and no completion mark reaches production.
 */
export class ReadThroughFileRepository extends FileRepository {
  readonly #own = new InMemoryFileRepository();

  constructor(private readonly production: FileRepository) {
    super();
  }

  ping(): Promise<void> {
    return this.production.ping();
  }

  save(file: NewFile): Promise<void> {
    return this.#own.save(file);
  }

  async findBytes(key: FileKey): Promise<Uint8Array | undefined> {
    return (await this.#own.findBytes(key)) ?? (await this.production.findBytes(key));
  }

  async findMetadata(key: FileKey): Promise<FileMetadata | undefined> {
    return (await this.#own.findMetadata(key)) ?? (await this.production.findMetadata(key));
  }

  markOwnerCompleted(): Promise<void> {
    return this.#own.markOwnerCompleted();
  }

  deleteExpired(): Promise<number> {
    return this.#own.deleteExpired();
  }

  deleteOrphans(): Promise<number> {
    return this.#own.deleteOrphans();
  }

  deleteByOwner(owner: FileOwner): Promise<void> {
    return this.#own.deleteByOwner(owner);
  }

  deleteFile(file: FileKey & FileOwner): Promise<void> {
    return this.#own.deleteFile(file);
  }
}
