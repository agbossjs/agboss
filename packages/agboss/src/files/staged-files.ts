import {
  FileRepository,
  isInlineFileStore,
  metadataOf,
  type FileKey,
  type FileMetadata,
  type FileOrphanSweep,
  type FileOwner,
  type FileOwnerCompletion,
  type FileSweep,
  type NewFile,
} from "../infrastructure/file.repository.js";
import type { FileRuntime } from "./visit-files.js";

/**
 * The files one tool call's answer would leave in the application's store (#1763): its inline files over the cap and the redacted
 * copies made for its model. They are held here and read from here until the answer is cleared, then saved; those of an answer
 * that is withheld are never written. A delete afterwards is no way out: equal bytes of two calls are one file of the store.
 */
export class StagedFiles {
  readonly #held = new Map<string, HeldFile>();

  /** `store` with the held files in front of it; one that keeps nothing holds nothing. */
  over(store: FileRepository): FileRepository {
    return isInlineFileStore(store) ? store : new StagedFileRepository(store, this.#held);
  }

  /** What an agent reads files with, the held ones included. */
  runtimeOver(runtime: FileRuntime | undefined): FileRuntime | undefined {
    if (runtime === undefined) return undefined;
    const context: FileRuntime["context"] = () => {
      const read = runtime.context();
      return { ...read, store: this.over(read.store) };
    };
    return { ...runtime, context };
  }

  /** Writes each held file to the store it was saved to: the answer is cleared. */
  async save(): Promise<void> {
    for (const { file, store } of this.#held.values()) await store.save(file);
    this.#held.clear();
  }
}

/** A file that waits, and the store it is for. */
interface HeldFile {
  readonly file: NewFile;
  readonly store: FileRepository;
}

const keyOf = ({ tenantId, fileId }: FileKey): string => JSON.stringify([tenantId, fileId]);

class StagedFileRepository extends FileRepository {
  constructor(
    private readonly store: FileRepository,
    private readonly held: Map<string, HeldFile>,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.store.ping();
  }

  save(file: NewFile): Promise<void> {
    this.held.set(keyOf(file), { file, store: this.store });
    return Promise.resolve();
  }

  findBytes(key: FileKey): Promise<Uint8Array | undefined> {
    const held = this.held.get(keyOf(key));
    return held === undefined ? this.store.findBytes(key) : Promise.resolve(held.file.bytes);
  }

  findMetadata(key: FileKey): Promise<FileMetadata | undefined> {
    const held = this.held.get(keyOf(key));
    return held === undefined
      ? this.store.findMetadata(key)
      : Promise.resolve(metadataOf(held.file));
  }

  markOwnerCompleted(completion: FileOwnerCompletion): Promise<void> {
    return this.store.markOwnerCompleted(completion);
  }

  deleteExpired(sweep: FileSweep): Promise<number> {
    return this.store.deleteExpired(sweep);
  }

  deleteOrphans(sweep: FileOrphanSweep): Promise<number> {
    return this.store.deleteOrphans(sweep);
  }

  deleteByOwner(owner: FileOwner): Promise<void> {
    return this.store.deleteByOwner(owner);
  }

  deleteFile(file: FileKey & FileOwner): Promise<void> {
    this.held.delete(keyOf(file));
    return this.store.deleteFile(file);
  }
}
