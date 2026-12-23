import {
  indexEntryOf,
  completedKeyOf,
  completionMarkKeyOf,
  completionOfBody,
  expiresKeyOf,
  fileKeyOf,
  indexKeyOf,
  ownerFolderOf,
  segmentOf,
  type StoredMetadata,
} from "./s3-file-layout.js";
import { metadataOf, type FileOwner, type FileOwnerCompletion } from "../file.repository.js";
import type { S3Client } from "./s3-client.js";

/**
 * What removes an owner's files from the bucket and every key that names them (#1400): the index entries of
 * `owners/`, `expires/` (the files with a ttl of their own) and `completed/`, and the `completion/` mark —
 * so an erasure, an orphan sweep and a workflow's sweep leave the same nothing.
 */
export class S3OwnerPurge {
  constructor(
    private readonly client: S3Client,
    private readonly prefix: string,
    private readonly storedAt: (object: string) => Promise<StoredMetadata | undefined>,
  ) {}

  /**
   * Everything of an owner removed: each file's `expires/` entry (when its ttl was indexed), its object and its
   * index entry, in that order — a sweep cut short finds the owner again — and last the owner's `completed/` entry
   * and `completion/` mark, read from the mark (or from `known`, a sweep's own read of the `completed/` entry).
   * The number of files that were there.
   */
  async purgeOwner(owner: FileOwner, known?: FileOwnerCompletion): Promise<number> {
    const mark = await this.client.get(`${this.prefix}${completionMarkKeyOf(owner)}`);
    const completion = mark === undefined ? known : completionOfBody(mark);
    let removed = 0;
    for await (const key of this.client.keys(`${this.prefix}${ownerFolderOf(owner)}`)) {
      const entry = indexEntryOf(key.slice(this.prefix.length));
      if (entry === undefined) continue;
      const object = `${this.prefix}${fileKeyOf(entry.tenant, entry.file)}`;
      const stored = completion === undefined ? undefined : await this.storedAt(object);
      if (completion !== undefined && stored?.ttl !== undefined)
        await this.client.delete(
          `${this.prefix}${expiresKeyOf(new Date(completion.completedAt.getTime() + stored.ttl), owner, stored.fileId)}`,
        );
      if ((await this.client.get(object, 1)) !== undefined) removed += 1;
      await this.client.delete(object);
      await this.client.delete(key);
    }
    if (completion !== undefined)
      await this.client.delete(`${this.prefix}${completedKeyOf(completion)}`);
    await this.client.delete(`${this.prefix}${completionMarkKeyOf(owner)}`);
    return removed;
  }

  /** One file of an owner removed; whether it was there. */
  async removedFile(owner: FileOwner, fileId: string): Promise<boolean> {
    const object = `${this.prefix}${fileKeyOf(segmentOf(owner.tenantId), segmentOf(fileId))}`;
    const stored = await this.storedAt(object);
    if (stored === undefined) return false;
    await this.client.delete(object);
    await this.client.delete(
      `${this.prefix}${indexKeyOf(metadataOf({ ...stored, createdAt: new Date(stored.createdAt) }))}`,
    );
    return true;
  }

  /** The owner's completion ended when it has no file left: its mark and its index entry go. */
  async endedIfEmpty(completion: FileOwnerCompletion): Promise<void> {
    for await (const key of this.client.keys(`${this.prefix}${ownerFolderOf(completion)}`))
      if (indexEntryOf(key.slice(this.prefix.length)) !== undefined) return;
    await this.client.delete(`${this.prefix}${completedKeyOf(completion)}`);
    await this.client.delete(`${this.prefix}${completionMarkKeyOf(completion)}`);
  }
}
