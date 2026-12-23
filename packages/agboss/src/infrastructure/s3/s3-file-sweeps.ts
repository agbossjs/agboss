import {
  type FileOrphanSweep,
  type FileOwner,
  type FileOwnerCompletion,
  type FileMetadata,
  type FileSweep,
} from "../file.repository.js";
import type { S3Client } from "./s3-client.js";
import { S3OwnerPurge } from "./s3-owner-purge.js";
import {
  completedFolderOf,
  completedKeyOf,
  completionBodyOf,
  completionMarkKeyOf,
  completionOfBody,
  expiresKeyOf,
  expiryBodyOf,
  expiryOfBody,
  fileKeyOf,
  indexEntryOf,
  isoOfKey,
  ownerFolderOf,
  ownerOfEntryBody,
  segmentOf,
  storedMetadataOf,
  tenantFilesOf,
  textOf,
  type IndexEntry,
  type StoredMetadata,
} from "./s3-file-layout.js";

/** How much of a file's object is read for its metadata: past it, the whole object. */
const METADATA_READ = 16 * 1024;

/**
 * What `S3FileRepository` does with the completion indexes (#1316): `completed/<workflow>/<time>/…`
 * and `expires/<time>/…` for the ttl sweep, the owners' index for orphans — each read only as far as
 * its time is up.
 */
export class S3FileSweeps {
  readonly #client: S3Client;
  readonly #prefix: string;
  readonly #purge: S3OwnerPurge;

  constructor(client: S3Client, prefix: string) {
    this.#client = client;
    this.#prefix = prefix;
    this.#purge = new S3OwnerPurge(client, prefix, (object) => this.storedAt(object));
  }

  async markCompleted(completion: FileOwnerCompletion): Promise<void> {
    const mark = `${this.#prefix}${completionMarkKeyOf(completion)}`;
    const isNew = await this.#client.putIfAbsent(mark, completionBodyOf(completion), {});
    // a call again after a crash in the middle goes on from the first moment, never a later one
    const first = isNew ? undefined : await this.#client.get(mark);
    const at = first === undefined ? completion : completionOfBody(first);
    const completed = `${this.#prefix}${completedKeyOf(at)}`;
    await this.#client.putIfAbsent(completed, completionBodyOf(at), {});
    // a file with a time of its own is up before its workflow's: indexed by when
    const written = [completed];
    for await (const key of this.#client.keys(`${this.#prefix}${ownerFolderOf(completion)}`)) {
      const entry = indexEntryOf(key.slice(this.#prefix.length));
      if (entry === undefined) continue;
      const stored = await this.storedAt(`${this.#prefix}${fileKeyOf(entry.tenant, entry.file)}`);
      if (stored?.ownerId === at.ownerId) written.push(...(await this.#indexedExpiry(at, stored)));
    }
    // the owner was purged meanwhile, its mark with it: nothing would find these keys again (#1400)
    if ((await this.#client.get(mark, 1)) === undefined)
      for (const key of written) await this.#client.delete(key);
  }

  /** The `expires/` entry of a file with a ttl of its own, written when it is not there: its key, none without a ttl. */
  async #indexedExpiry(
    at: FileOwnerCompletion,
    file: Pick<FileMetadata, "fileId" | "ttl">,
  ): Promise<readonly string[]> {
    if (file.ttl === undefined) return [];
    const expiresAt = new Date(at.completedAt.getTime() + file.ttl);
    const key = `${this.#prefix}${expiresKeyOf(expiresAt, at, file.fileId)}`;
    await this.#client.putIfAbsent(key, expiryBodyOf(at, file.fileId), {});
    return [key];
  }

  /**
   * A file with a ttl of its own saved once its owner completed (#1400) is indexed by when it is up,
   * `completedAt + ttl` from the owner's first moment: `markCompleted` indexed only the files it found.
   */
  async indexPostCompletionExpiry(file: FileMetadata): Promise<void> {
    if (file.ttl === undefined) return;
    const mark = await this.#client.get(`${this.#prefix}${completionMarkKeyOf(file)}`);
    if (mark !== undefined) await this.#indexedExpiry(completionOfBody(mark), file);
  }

  async deleteExpired(sweep: FileSweep): Promise<number> {
    let removed = 0;
    for (const [workflow, cutoff] of sweep.cutoffsByWorkflow)
      removed += await this.#sweptWorkflow(workflow, cutoff);
    return removed + (await this.#sweptExpiries(sweep.now));
  }

  /** The owners of one workflow that completed before its cutoff: the index is read to there only. */
  async #sweptWorkflow(workflow: string, cutoff: Date): Promise<number> {
    let removed = 0;
    const until = cutoff.toISOString();
    const folder = `${this.#prefix}${completedFolderOf(workflow)}`;
    for await (const key of this.#client.keys(folder)) {
      const at = isoOfKey(key.slice(folder.length));
      // the keys sort by the time: the first not up ends the look
      if (at === undefined || at >= until) break;
      const body = await this.#client.get(key);
      if (body === undefined) continue;
      const completion = completionOfBody(body);
      removed += await this.purgeOwner(completion, completion);
    }
    return removed;
  }

  /** The files with a ttl of their own that are up at `now`: the index is read to there only. */
  async #sweptExpiries(now: Date): Promise<number> {
    let removed = 0;
    const until = now.toISOString();
    const expires = `${this.#prefix}expires/`;
    for await (const key of this.#client.keys(expires)) {
      const at = isoOfKey(key.slice(expires.length));
      if (at === undefined || at >= until) break;
      const body = await this.#client.get(key);
      if (body === undefined) continue;
      const { completion, fileId } = expiryOfBody(body);
      if (await this.#purge.removedFile(completion, fileId)) removed += 1;
      await this.#purge.endedIfEmpty(completion);
      // last: it is what a sweep cut short finds the rest by
      await this.#client.delete(key);
    }
    return removed;
  }

  /**
   * The index is read whole (its keys sort by owner, not by time), an owner at a time: the newest
   * file of an owner decides, an owner with a completion mark is the sweep's by ttl, never this one's.
   */
  async deleteOrphans(sweep: FileOrphanSweep): Promise<number> {
    let removed = 0;
    let current: { key: string; entry: IndexEntry; newest: number } | undefined;
    const settle = async (): Promise<void> => {
      if (current === undefined) return;
      const { key, entry, newest } = current;
      current = undefined;
      if (newest >= sweep.createdBefore.getTime()) return;
      const owner = await this.#ownerOf(key, entry);
      if (owner === undefined) return;
      const mark = `${this.#prefix}${completionMarkKeyOf(owner)}`;
      if ((await this.#client.get(mark, 1)) !== undefined) return;
      if (await sweep.isLive(owner)) return;
      removed += await this.purgeOwner(owner);
    };
    for await (const key of this.#client.keys(`${this.#prefix}owners/`)) {
      const entry = indexEntryOf(key.slice(this.#prefix.length));
      if (entry === undefined) continue;
      if (current?.entry.tenant !== entry.tenant || current.entry.owner !== entry.owner) {
        await settle();
        current = { key, entry, newest: 0 };
      }
      current.newest = Math.max(current.newest, entry.savedAt);
    }
    await settle();
    return removed;
  }

  /**
   * Every file of every owner of a tenant removed (an erasure, #1471): the owners are read from the tenant's
   * part of the index first, each is removed as `purgeOwner` does, then every object still in the tenant's own
   * folder (#1400: a save that died before its index entry); the number of files that were there.
   */
  async erasedTenant(tenantId: string): Promise<number> {
    let removed = 0;
    for (const owner of await this.#ownersOfTenant(tenantId))
      removed += await this.purgeOwner(owner);
    for await (const object of this.#client.keys(`${this.#prefix}${tenantFilesOf(tenantId)}`)) {
      await this.#client.delete(object);
      removed += 1;
    }
    return removed;
  }

  /** The owners the tenant's part of the index names, and the ones that completed with no file left (or none yet). */
  async #ownersOfTenant(tenantId: string): Promise<readonly FileOwner[]> {
    const owners = new Map<string, FileOwner>();
    const folder = `${this.#prefix}owners/${segmentOf(tenantId)}/`;
    for await (const key of this.#client.keys(folder)) {
      const entry = indexEntryOf(key.slice(this.#prefix.length));
      if (entry === undefined || owners.has(entry.owner)) continue;
      const owner = await this.#ownerOf(key, entry);
      if (owner?.tenantId === tenantId) owners.set(entry.owner, owner);
    }
    // an owner in no index of files: its mark names it
    const marks = `${this.#prefix}completion/${segmentOf(tenantId)}/`;
    for await (const key of this.#client.keys(marks)) {
      const body = await this.#client.get(key);
      if (body === undefined) continue;
      const { tenantId: markTenant, ownerId } = completionOfBody(body);
      if (markTenant === tenantId) owners.set(segmentOf(ownerId), { tenantId, ownerId });
    }
    return [...owners.values()];
  }

  /** Everything of an owner removed (an erasure), the files no index entry names too. */
  erasedOwner(owner: FileOwner): Promise<number> {
    return this.#purge.purgeOwner(owner, { isErasure: true });
  }

  /** The owner of an index entry: from its key, else (a digest) from its body. */
  async #ownerOf(key: string, entry: IndexEntry): Promise<FileOwner | undefined> {
    const tenantId = textOf(entry.tenant);
    const ownerId = textOf(entry.owner);
    if (tenantId !== undefined && ownerId !== undefined) return { tenantId, ownerId };
    const body = await this.#client.get(key);
    return body === undefined ? undefined : ownerOfEntryBody(body);
  }

  /** Everything of an owner removed, its `expires/`, `completed/` and `completion/` keys too (#1400); the files there were. */
  purgeOwner(owner: FileOwner, known?: FileOwnerCompletion): Promise<number> {
    return this.#purge.purgeOwner(owner, { known });
  }

  /** A file's stored metadata at an object's key: the start of its body, else the whole one. */
  async storedAt(object: string): Promise<StoredMetadata | undefined> {
    const head = await this.#client.get(object, METADATA_READ);
    if (head === undefined) return undefined;
    // a metadata longer than the read (a very long filename): the whole object
    return storedMetadataOf(head) ?? storedMetadataOf((await this.#client.get(object)) ?? head);
  }
}
