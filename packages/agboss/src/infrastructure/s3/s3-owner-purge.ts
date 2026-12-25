import {
  indexEntryOf,
  completedKeyOf,
  completionMarkKeyOf,
  emptyExpiryKeyOf,
  expiresKeyOf,
  expiryBodyOf,
  fileKeyOf,
  ownerFolderOf,
  segmentOf,
  type StoredMetadata,
} from "./s3-file-layout.js";
import type { FileOwner, FileOwnerCompletion } from "../file.repository.js";
import { UnreadableRecords } from "../unreadable-records.js";
import type { S3FileRecords } from "./s3-records.js";

/** One purge in progress: whose, the completion it knows, and what it has removed so far. */
export interface Purge {
  readonly owner: FileOwner;
  readonly completion: FileOwnerCompletion | undefined;
  /** What was removed, by the file's id: one saved again meanwhile is one file. */
  readonly files: Map<string, StoredMetadata>;
  /** What it could not read, and left with every key that finds it again. */
  readonly unreadable: UnreadableRecords;
}

/**
 * What removes an owner's files from the bucket and every key that names them (#1400): the index entries of
 * `owners/`, `expires/` (the files with a ttl of their own) and `completed/`, and the `completion/` mark —
 * so an erasure, an orphan sweep and a workflow's sweep leave the same nothing. What names a file goes after it: a
 * purge that dies anywhere is found again, and one whose delete fails has not forgotten the file.
 *
 * A save writes the object, then its index entry; a purge deletes the entry, then looks for the object once more. So
 * whichever way the two interleave, the purge sees the object or its entry outlives the purge: no file is left that
 * nothing names.
 */
export class S3OwnerPurge {
  constructor(private readonly records: S3FileRecords) {}

  /**
   * Everything of an owner that its index names removed: each file's `expires/` entry (when its ttl was indexed), its
   * object and its index entry, in that order, and last the owner's `completed/` entry and `completion/` mark, read
   * from the mark (or from `known`, a sweep's own read of the `completed/` entry). What it removed. A record that cannot
   * be read fails it, once the rest is removed.
   */
  async purgeOwner(owner: FileOwner, known?: FileOwnerCompletion): Promise<Purge> {
    const purge = await this.purgeReadable(owner, known);
    purge.unreadable.check();
    return purge;
  }

  /** `purgeOwner` for a caller with more to remove, which looks at `unreadable` itself. */
  async purgeReadable(owner: FileOwner, known?: FileOwnerCompletion): Promise<Purge> {
    const unreadable = new UnreadableRecords();
    const markOf = async () => (await unreadable.past(() => this.records.markOf(owner)))?.value;
    const completion = (await markOf()) ?? known;
    const purge: Purge = { owner, completion, files: new Map(), unreadable };
    // a purge that dies after deleting the last file and before removing the mark leaves no owner entry:
    // this expiry lets the sweep remove the mark and its completed/ entry a day later, even on Ttl.Forever
    if (completion !== undefined) await this.#putEmptyExpiry(completion);
    await this.#removeIndexed(purge);
    // read again: the owner may have completed while its files went
    const last = (await markOf()) ?? completion;
    if (last === undefined || !unreadable.isEmpty) return purge;
    if (completion === undefined) await this.#putEmptyExpiry(last);
    await this.#removeCompletion(purge, last);
    // a file saved until the mark went may have an `expires/` entry, which only the completion names
    const ended: Purge = { ...purge, completion: last };
    await this.#removeIndexed(ended);
    return ended;
  }

  #delete(key: string): Promise<void> {
    return this.records.client.delete(`${this.records.prefix}${key}`);
  }

  /** The keys below a folder, without the driver's prefix. */
  async *#keys(folder: string): AsyncGenerator<string> {
    const { client, prefix } = this.records;
    for await (const key of client.keys(`${prefix}${folder}`)) yield key.slice(prefix.length);
  }

  /** The files the owner's index names, each with its entry; another owner's file (a save it was refused for) stays. */
  async #removeIndexed(purge: Purge): Promise<void> {
    for await (const key of this.#keys(ownerFolderOf(purge.owner))) {
      const entry = indexEntryOf(key);
      if (entry === undefined) continue;
      const object = fileKeyOf(entry.tenant, entry.file);
      await purge.unreadable.past(() => this.#removeNamed(purge, object, key));
    }
  }

  /** The file an index entry names removed, then the entry. */
  async #removeNamed(purge: Purge, object: string, entry: string): Promise<void> {
    const stored = await this.records.storedOrGone(object);
    if (stored !== undefined) await this.removeOwn(purge, object, stored);
    // asked though it is not there: a bucket that keeps versions says so again, and the entry is not lost
    else await this.#delete(object);
    await this.#delete(entry);
    // a save may have ended between the look and the entry's delete: its entry is gone, the file is not
    const landed = await this.records.storedAt(object);
    if (landed !== undefined) await this.removeOwn(purge, object, landed);
  }

  /** An object removed when it is the owner's, its `expires/` entry first. */
  async removeOwn(purge: Purge, object: string, stored: StoredMetadata): Promise<void> {
    if (stored.ownerId !== purge.owner.ownerId) return;
    purge.files.set(stored.fileId, stored);
    for (const key of expiriesOf(purge.owner, purge.completion, [stored])) await this.#delete(key);
    await this.#delete(object);
  }

  /**
   * The keys of a completion and its mark removed — and the keys once more: a completion told a second time may have
   * written them again until its mark went, and one that ends after that takes its own back.
   */
  async #removeCompletion(purge: Purge, completion: FileOwnerCompletion): Promise<void> {
    const keys = [
      completedKeyOf(completion),
      ...expiriesOf(purge.owner, completion, [...purge.files.values()]),
    ];
    for (const key of keys) await this.#delete(key);
    await this.#delete(completionMarkKeyOf(purge.owner));
    for (const key of keys) await this.#delete(key);
    // last: it lets a sweep finish removing completed/ and completion/ if this purge dies first; left behind after the mark goes, it waits up to a day for deleteExpired
    await this.#delete(emptyExpiryKeyOf(completion));
  }

  /** Writes the owner's empty expiry entry so a crash between file delete and mark delete is cleaned up a day later. */
  async #putEmptyExpiry(completion: FileOwnerCompletion): Promise<void> {
    await this.records.client.putIfAbsent(
      `${this.records.prefix}${emptyExpiryKeyOf(completion)}`,
      expiryBodyOf(completion, undefined),
      {},
    );
  }

  /** One file of an owner removed, with every index entry that names it (one per save of it); whether it was there. */
  async removedFile(owner: FileOwner, fileId: string): Promise<boolean> {
    const file = segmentOf(fileId);
    const object = fileKeyOf(segmentOf(owner.tenantId), file);
    const isRemoved = async (): Promise<boolean> => {
      if ((await this.records.storedAt(object))?.ownerId !== owner.ownerId) return false;
      await this.#delete(object);
      return true;
    };
    const wasThere = await isRemoved();
    for await (const key of this.#keys(ownerFolderOf(owner)))
      if (indexEntryOf(key)?.file === file) await this.#delete(key);
    // looked for again once its entries are gone, as `purgeOwner` does
    return (await isRemoved()) || wasThere;
  }

  /** Whether the owner's index names a file; one whose object is gone still counts: the probe of an ended tree (#1689) fails closed. */
  async hasFiles(owner: FileOwner): Promise<boolean> {
    for await (const key of this.#keys(ownerFolderOf(owner)))
      if (indexEntryOf(key) !== undefined) return true;
    return false;
  }

  /**
   * The entry of an owner that completes with no file, written before its mark: whatever is written after it, by a call that
   * dies too, is found by the sweep a day later, for a workflow whose files are kept for ever as well. Its key, when written.
   */
  async indexedEmpty(completion: FileOwnerCompletion): Promise<string | undefined> {
    if (await this.hasFiles(completion)) return undefined;
    // the first moment counts, as for the mark
    const at = (await this.records.markOf(completion)) ?? completion;
    const key = `${this.records.prefix}${emptyExpiryKeyOf(at)}`;
    await this.records.client.putIfAbsent(key, expiryBodyOf(at, undefined), {});
    return key;
  }

  /** An owner's completion ended: its index entry goes, then its mark. */
  async endCompletion(completion: FileOwnerCompletion): Promise<void> {
    await this.#delete(completedKeyOf(completion));
    await this.#delete(completionMarkKeyOf(completion));
  }
}

/** The `expires/` keys of the files with a ttl of their own, from the owner's completion. */
function expiriesOf(
  owner: FileOwner,
  completion: FileOwnerCompletion | undefined,
  files: readonly StoredMetadata[],
): readonly string[] {
  if (completion === undefined) return [];
  const from = completion.completedAt.getTime();
  return files.flatMap(({ ttl, fileId }) =>
    ttl === undefined ? [] : [expiresKeyOf(new Date(from + ttl), owner, fileId)],
  );
}
