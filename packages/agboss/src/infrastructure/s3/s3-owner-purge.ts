import {
  indexEntryOf,
  completedKeyOf,
  completionMarkKeyOf,
  completionOfBody,
  expiresKeyOf,
  fileKeyOf,
  ownerFilesOf,
  ownerFolderOf,
  segmentOf,
  tenantFilesOf,
  textOf,
  type StoredMetadata,
} from "./s3-file-layout.js";
import type { FileOwner, FileOwnerCompletion } from "../file.repository.js";
import type { S3Client } from "./s3-client.js";

/** One purge in progress: whose, the completion it knew at its start, and what it has removed so far. */
interface Purge {
  readonly owner: FileOwner;
  readonly completion: FileOwnerCompletion | undefined;
  /** The files that were there. */
  readonly files: StoredMetadata[];
}

/**
 * What removes an owner's files from the bucket and every key that names them (#1400): the index entries of
 * `owners/`, `expires/` (the files with a ttl of their own) and `completed/`, and the `completion/` mark —
 * so an erasure, an orphan sweep and a workflow's sweep leave the same nothing. What names a file goes after it: a
 * purge that dies anywhere is found again, and one whose delete fails has not forgotten the file.
 */
export class S3OwnerPurge {
  constructor(
    private readonly client: S3Client,
    private readonly prefix: string,
    private readonly storedAt: (object: string) => Promise<StoredMetadata | undefined>,
  ) {}

  /**
   * Everything of an owner removed: each file's `expires/` entry (when its ttl was indexed), its object and its
   * index entry, in that order, and last the owner's `completed/` entry and `completion/` mark, read from the mark (or
   * from `known`, a sweep's own read of the `completed/` entry). An erasure looks for the files no entry names too.
   * The number of files that were there.
   */
  async purgeOwner(
    owner: FileOwner,
    options: { readonly known?: FileOwnerCompletion | undefined; readonly isErasure?: boolean },
  ): Promise<number> {
    const completion = (await this.#markOf(owner)) ?? options.known;
    const purge: Purge = { owner, completion, files: [] };
    for await (const key of this.client.keys(`${this.prefix}${ownerFolderOf(owner)}`)) {
      const entry = indexEntryOf(key.slice(this.prefix.length));
      if (entry === undefined) continue;
      await this.#removeObject(purge, `${this.prefix}${fileKeyOf(entry.tenant, entry.file)}`);
      await this.client.delete(key);
    }
    if (options.isErasure === true) await this.#removeUnindexed(purge);
    // read again: the owner may have completed while its files went
    const last = (await this.#markOf(owner)) ?? completion;
    if (last !== undefined) await this.#removeCompletion(purge, last);
    return purge.files.length;
  }

  /** The owner's completion, from its mark. */
  async #markOf(owner: FileOwner): Promise<FileOwnerCompletion | undefined> {
    const mark = await this.client.get(`${this.prefix}${completionMarkKeyOf(owner)}`);
    return mark === undefined ? undefined : completionOfBody(mark);
  }

  /** The object of an entry removed, its `expires/` entry first; another owner's file (a save it was refused for) stays. */
  async #removeObject(purge: Purge, object: string): Promise<void> {
    const stored = await this.storedAt(object);
    if (stored !== undefined) {
      if (stored.ownerId !== purge.owner.ownerId) return;
      purge.files.push(stored);
      for (const key of this.#expiriesOf(purge.owner, purge.completion, [stored]))
        await this.client.delete(key);
    }
    await this.client.delete(object);
  }

  /** The owner's files that no index entry names: a save died between the two, or an erasure took the entry alone. */
  async #removeUnindexed(purge: Purge): Promise<void> {
    const { owner } = purge;
    const folder = `${this.prefix}${tenantFilesOf(owner.tenantId)}`;
    for await (const object of this.client.keys(`${this.prefix}${ownerFilesOf(owner)}`))
      if (textOf(object.slice(folder.length))?.startsWith(owner.ownerId) === true)
        await this.#removeObject(purge, object);
  }

  /**
   * The keys of a completion and its mark removed — and the keys once more: a completion told a second time may have
   * written them again until its mark went, and one that ends after that takes its own back.
   */
  async #removeCompletion(purge: Purge, completion: FileOwnerCompletion): Promise<void> {
    const keys = [
      `${this.prefix}${completedKeyOf(completion)}`,
      ...this.#expiriesOf(purge.owner, completion, purge.files),
    ];
    for (const key of keys) await this.client.delete(key);
    await this.client.delete(`${this.prefix}${completionMarkKeyOf(purge.owner)}`);
    for (const key of keys) await this.client.delete(key);
  }

  /** The `expires/` keys of the files with a ttl of their own, from the owner's completion. */
  #expiriesOf(
    owner: FileOwner,
    completion: FileOwnerCompletion | undefined,
    files: readonly StoredMetadata[],
  ): readonly string[] {
    if (completion === undefined) return [];
    const from = completion.completedAt.getTime();
    return files.flatMap(({ ttl, fileId }) =>
      ttl === undefined
        ? []
        : [`${this.prefix}${expiresKeyOf(new Date(from + ttl), owner, fileId)}`],
    );
  }

  /** One file of an owner removed, with every index entry that names it (one per save of it); whether it was there. */
  async removedFile(owner: FileOwner, fileId: string): Promise<boolean> {
    const file = segmentOf(fileId);
    const object = `${this.prefix}${fileKeyOf(segmentOf(owner.tenantId), file)}`;
    const isThere = (await this.storedAt(object))?.ownerId === owner.ownerId;
    if (isThere) await this.client.delete(object);
    for await (const key of this.client.keys(`${this.prefix}${ownerFolderOf(owner)}`))
      if (indexEntryOf(key.slice(this.prefix.length))?.file === file) await this.client.delete(key);
    return isThere;
  }

  /** The owner's completion ended when it has no file left: its mark and its index entry go. */
  async endedIfEmpty(completion: FileOwnerCompletion): Promise<void> {
    for await (const key of this.client.keys(`${this.prefix}${ownerFolderOf(completion)}`))
      if (indexEntryOf(key.slice(this.prefix.length)) !== undefined) return;
    await this.client.delete(`${this.prefix}${completedKeyOf(completion)}`);
    await this.client.delete(`${this.prefix}${completionMarkKeyOf(completion)}`);
  }
}
