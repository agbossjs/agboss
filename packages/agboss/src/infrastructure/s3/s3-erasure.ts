import {
  completionFolderOf,
  DELETE_PROBE_KEY,
  EXPIRES_FOLDER,
  COMPLETED_FOLDER,
  ownersNamedBy,
  segmentOf,
  tenantFilesOf,
  tenantOfTimedKey,
  tenantOwnersOf,
} from "./s3-file-layout.js";
import type { Purge, S3OwnerPurge } from "./s3-owner-purge.js";
import type { S3FileRecords } from "./s3-records.js";

/**
 * The erasures of the bucket's files (#1471, #1400): of a tenant, or of the roots of an owner or a thread. Each ends
 * with a look at the files themselves, not only at what names them, and fails where an answer does not tell whether a
 * file is the erased's.
 */
export class S3FileErasure {
  constructor(
    private readonly records: S3FileRecords,
    private readonly purge: S3OwnerPurge,
  ) {}

  /**
   * Fails on a bucket that keeps versions, before any file is touched: an object of the store's own is written and
   * deleted, and the bucket's answer to that delete says whether it was only hidden.
   */
  async probe(): Promise<void> {
    const key = `${this.records.prefix}${DELETE_PROBE_KEY}`;
    await this.records.client.putIfAbsent(key, new Uint8Array(), {});
    await this.records.client.delete(key);
  }

  /** The keys below a folder, without the driver's prefix. */
  async *#keys(folder: string): AsyncGenerator<string> {
    const { client, prefix } = this.records;
    for await (const key of client.keys(`${prefix}${folder}`)) yield key.slice(prefix.length);
  }

  /**
   * Every file of some owners of a tenant removed: what each one's index names, then the files no entry names (a save
   * that died before it wrote one, one that ended as the entry went). Those are looked for in one listing of the
   * tenant's files for all the owners together, and read are only the ones whose id tells no owner, or one of these.
   */
  async erasedOwners(tenantId: string, owners: readonly string[]): Promise<number> {
    const purges = new Map<string, Purge>();
    for (const ownerId of owners)
      purges.set(ownerId, await this.purge.purgeOwner({ tenantId, ownerId }));
    if (purges.size > 0) await this.#removeUnindexed(tenantId, purges);
    return [...purges.values()].reduce((sum, purge) => sum + purge.files.size, 0);
  }

  async #removeUnindexed(tenantId: string, purges: ReadonlyMap<string, Purge>): Promise<void> {
    const folder = tenantFilesOf(tenantId);
    for await (const object of this.#keys(folder)) {
      const named = ownersNamedBy(object.slice(folder.length));
      if (named?.some((ownerId) => purges.has(ownerId)) === false) continue;
      const stored = await this.records.storedOrGone(object);
      const purge = stored === undefined ? undefined : purges.get(stored.ownerId);
      if (stored !== undefined && purge !== undefined)
        await this.purge.removeOwn(purge, object, stored);
    }
  }

  /**
   * Everything of a tenant removed, found by the keys alone (each names its tenant), so no record that cannot be read
   * keeps a byte: its files, then what names them, then the files that landed meanwhile. The number of files.
   */
  async erasedTenant(tenantId: string): Promise<number> {
    const files = await this.#removeAll(tenantFilesOf(tenantId));
    await this.#removeAll(tenantOwnersOf(tenantId));
    await this.#removeAll(completionFolderOf(tenantId));
    const tenant = segmentOf(tenantId);
    // sorted by time, not by tenant: read whole, a page of keys at a time
    for (const folder of [COMPLETED_FOLDER, EXPIRES_FOLDER])
      await this.#removeAll(folder, (key) => tenantOfTimedKey(key) === tenant);
    return files + (await this.#removeAll(tenantFilesOf(tenantId)));
  }

  /** The objects below a folder removed, the ones `isOurs` names; how many. */
  async #removeAll(folder: string, isOurs: (key: string) => boolean = () => true): Promise<number> {
    let removed = 0;
    for await (const key of this.#keys(folder)) {
      if (!isOurs(key)) continue;
      await this.records.client.delete(`${this.records.prefix}${key}`);
      removed += 1;
    }
    return removed;
  }
}
