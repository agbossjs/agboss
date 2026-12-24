import { randomUUID } from "node:crypto";
import { days, type Milliseconds } from "../../units/index.js";
import type { Clock } from "../clock.js";
import { UnreadableRecords } from "../unreadable-records.js";
import {
  completionFolderOf,
  DELETE_PROBES_FOLDER,
  deleteProbeKeyOf,
  EXPIRES_FOLDER,
  COMPLETED_FOLDER,
  isoOfKey,
  ownersNamedBy,
  segmentOf,
  tenantFilesOf,
  tenantOfTimedKey,
  tenantOwnersOf,
} from "./s3-file-layout.js";
import type { Purge, S3OwnerPurge } from "./s3-owner-purge.js";
import type { S3FileRecords } from "./s3-records.js";
import { RefusedReads } from "./s3-refused-reads.js";

/** How old a probe is that no erasure is still about to delete. */
const PROBE_LEFT_AFTER: Milliseconds = days(1);

/**
 * The erasures of the bucket's files (#1471, #1400): of a tenant, or of the roots of an owner or a thread. Each ends
 * with a look at the files themselves, not only at what names them, and fails where an answer does not tell whether a
 * file is the erased's.
 */
export class S3FileErasure {
  constructor(
    private readonly records: S3FileRecords,
    private readonly purge: S3OwnerPurge,
    private readonly clock: Clock,
  ) {}

  /**
   * Fails on a bucket that keeps versions, before any file is touched: an object of the store's own is written and
   * deleted, and the bucket's answer to that delete says whether it was only hidden. The object is this erasure's own:
   * of two that shared one, the second would delete what is not there, and be told nothing.
   */
  async probe(): Promise<void> {
    const { client, prefix } = this.records;
    const now = this.clock.now();
    const key = `${prefix}${this.#ownKey()}`;
    await client.putIfAbsent(key, new Uint8Array(), {});
    await client.delete(key);
    // the ones of erasures that died over theirs; the keys sort by the time
    const until = new Date(now.getTime() - PROBE_LEFT_AFTER).toISOString();
    for await (const left of this.#keys(DELETE_PROBES_FOLDER)) {
      const writtenAt = isoOfKey(left);
      if (writtenAt === undefined || writtenAt >= until) break;
      await client.delete(`${prefix}${left}`);
    }
  }

  /** The key of an object of this erasure's own. */
  #ownKey(): string {
    return deleteProbeKeyOf(this.clock.now(), randomUUID());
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
   * One that cannot be read, or that the bucket refuses to read alone, may be the erased's: the rest is erased, then it
   * fails with all of them named.
   */
  async erasedOwners(tenantId: string, owners: readonly string[]): Promise<number> {
    const purges = new Map<string, Purge>();
    const refused = new RefusedReads(this.records, () => this.#ownKey());
    const unreadable = new UnreadableRecords(refused.recordOf);
    for (const ownerId of owners) {
      const own = new UnreadableRecords(refused.recordOf);
      const purge = await this.purge.purgeReadable({ tenantId, ownerId }, undefined, own);
      purges.set(ownerId, purge);
      unreadable.addAll(purge.unreadable);
    }
    if (purges.size > 0) await this.#removeUnindexed(tenantId, purges, unreadable);
    await refused.end();
    unreadable.check();
    return [...purges.values()].reduce((sum, purge) => sum + purge.files.size, 0);
  }

  async #removeUnindexed(
    tenantId: string,
    purges: ReadonlyMap<string, Purge>,
    unreadable: UnreadableRecords,
  ): Promise<void> {
    const folder = tenantFilesOf(tenantId);
    for await (const object of this.#keys(folder)) {
      // the folder itself, an empty object that a console or a mounted file system makes
      if (object === folder) continue;
      const named = ownersNamedBy(object.slice(folder.length));
      if (named?.some((ownerId) => purges.has(ownerId)) === false) continue;
      await unreadable.past(() => this.#removeUnnamed(object, purges), object);
    }
  }

  /** A file removed when its metadata names one of the erased owners. */
  async #removeUnnamed(object: string, purges: ReadonlyMap<string, Purge>): Promise<void> {
    const stored = await this.records.storedOrGone(object);
    const purge = stored === undefined ? undefined : purges.get(stored.ownerId);
    if (stored !== undefined && purge !== undefined)
      await this.purge.removeOwn(purge, object, stored);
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
