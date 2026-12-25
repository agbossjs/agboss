import type { Clock } from "../clock.js";
import {
  isOrphan,
  type FileMetadata,
  type FileOrphanSweep,
  type FileOwner,
  type FileOwnerCompletion,
  type FileSweep,
} from "../file.repository.js";
import { RecordPauses, type PausedLook } from "../record-pauses.js";
import type { S3Client } from "./s3-client.js";
import type { S3OwnerPurge } from "./s3-owner-purge.js";
import type { S3FileRecords } from "./s3-records.js";
import { pastRefused } from "./s3-refused-reads.js";
import {
  completedFolderOf,
  completedKeyOf,
  completionBodyOf,
  completionMarkKeyOf,
  EXPIRES_FOLDER,
  expiresKeyOf,
  expiryBodyOf,
  fileKeyOf,
  indexEntryOf,
  isoOfKey,
  ownerFolderOf,
  segmentOf,
  type IndexEntry,
} from "./s3-file-layout.js";

/** How often keys taken back are written again: each time takes one more sweep that ended the completion beside them. */
const MOST_ROUNDS = 5;

/** An owner as the look for orphans meets it: one entry of its index, and when its newest file was saved. */
interface OwnerEntry {
  readonly key: string;
  readonly entry: IndexEntry;
  newest: number;
}

/**
 * What `S3FileRepository` does with the completion indexes (#1316): `completed/<workflow>/<time>/…`
 * and `expires/<time>/…` for the ttl sweep, the owners' index for orphans — each read only as far as
 * its time is up.
 */
export class S3FileSweeps {
  readonly #client: S3Client;
  readonly #prefix: string;

  constructor(
    private readonly records: S3FileRecords,
    private readonly purge: S3OwnerPurge,
    private readonly clock: Clock,
    /** The entries each sweep leaves alone for a while: a record behind them cannot be read. */
    private readonly pauses = {
      expired: new RecordPauses(clock, "a2a file"),
      orphans: new RecordPauses(clock, "a2a file"),
    },
  ) {
    this.#client = records.client;
    this.#prefix = records.prefix;
  }

  async markCompleted(completion: FileOwnerCompletion): Promise<void> {
    const mark = `${this.#prefix}${completionMarkKeyOf(completion)}`;
    const empty = await this.purge.indexedEmpty(completion);
    // a call again after a crash in the middle goes on from the first moment, never a later one
    await this.#client.putIfAbsent(mark, completionBodyOf(completion), {});
    await this.#whileMarked(completion, async (at) => {
      const completed = `${this.#prefix}${completedKeyOf(at)}`;
      await this.#client.putIfAbsent(completed, completionBodyOf(at), {});
      // a file with a time of its own is up before its workflow's: indexed by when
      const written = [completed];
      for await (const key of this.#client.keys(`${this.#prefix}${ownerFolderOf(at)}`)) {
        const entry = indexEntryOf(key.slice(this.#prefix.length));
        if (entry === undefined) continue;
        const stored = await this.records.storedAt(fileKeyOf(entry.tenant, entry.file));
        if (stored?.ownerId === at.ownerId)
          written.push(...(await this.#indexedExpiry(at, stored)));
      }
      return written;
    });
    // a purge took the mark meanwhile, and looked for this entry before it was there
    if (empty !== undefined && (await this.records.markOf(completion)) === undefined)
      await this.#client.delete(empty);
  }

  /**
   * The keys `write` makes from an owner's completion, there only while its mark is. A purge that took the mark
   * meanwhile would never find them again: they are taken back. A sweep that ended the completion may have put the mark
   * back before that, and counted on them: they are written again.
   */
  async #whileMarked(
    owner: FileOwner,
    write: (at: FileOwnerCompletion) => Promise<readonly string[]>,
  ): Promise<void> {
    for (let round = 0; round < MOST_ROUNDS; round += 1) {
      const at = await this.records.markOf(owner);
      if (at === undefined) return;
      const written = await write(at);
      if ((await this.records.markOf(owner)) !== undefined) return;
      for (const key of written) await this.#client.delete(key);
    }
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
    await this.#whileMarked(file, (at) => this.#indexedExpiry(at, file));
  }

  /**
   * A record that cannot be read, or that the bucket refuses to read alone (403), is passed over, and the sweep fails at
   * its end with each one named: the oldest are read first each time, so one that stopped the sweep would keep every
   * owner behind it for ever. What finds it again stays, and is left alone for a growing while (`maxRetryPause`).
   */
  deleteExpired(sweep: FileSweep): Promise<number> {
    return this.#pastRefused((sweeps) => sweeps.#expired(sweep));
  }

  /** `sweep` past the objects the bucket refuses to read, as an erasure goes past them. */
  #pastRefused(sweep: (sweeps: S3FileSweeps) => Promise<number>): Promise<number> {
    return pastRefused(this.records, this.clock, (records, purge) =>
      sweep(new S3FileSweeps(records, purge, this.clock, this.pauses)),
    );
  }

  async #expired(sweep: FileSweep): Promise<number> {
    let removed = 0;
    const look = this.pauses.expired.look(sweep.maxRetryPause);
    for (const [workflow, cutoff] of sweep.cutoffsByWorkflow)
      removed += await this.#sweptWorkflow(workflow, cutoff, look);
    removed += await this.#sweptExpiries(sweep.now, look);
    look.end();
    return removed;
  }

  /** The owners of one workflow that completed before its cutoff: the index is read to there only. */
  async #sweptWorkflow(workflow: string, cutoff: Date, look: PausedLook): Promise<number> {
    let removed = 0;
    const until = cutoff.toISOString();
    const folder = `${this.#prefix}${completedFolderOf(workflow)}`;
    for await (const key of this.#client.keys(folder)) {
      const at = isoOfKey(key.slice(folder.length));
      // the keys sort by the time: the first not up ends the look
      if (at === undefined || at >= until) break;
      const swept = await look.past(key, () => this.#purgedAt(key.slice(this.#prefix.length)));
      removed += swept?.value ?? 0;
    }
    return removed;
  }

  /** The owner that a `completed/` entry names purged; how many files. */
  async #purgedAt(entry: string): Promise<number> {
    const completion = await this.records.completedAt(entry);
    if (completion === undefined) return 0;
    return (await this.purge.purgeOwner(completion, completion)).files.size;
  }

  /** The files with a ttl of their own that are up at `now`: the index is read to there only. */
  async #sweptExpiries(now: Date, look: PausedLook): Promise<number> {
    let removed = 0;
    const until = now.toISOString();
    const expires = `${this.#prefix}${EXPIRES_FOLDER}`;
    for await (const key of this.#client.keys(expires)) {
      const at = isoOfKey(key.slice(expires.length));
      if (at === undefined || at >= until) break;
      const swept = await look.past(key, () => this.#sweptExpiry(key));
      if (swept?.value === true) removed += 1;
    }
    return removed;
  }

  /** The file that an `expires/` entry names removed, then the entry; whether the file was there. */
  async #sweptExpiry(key: string): Promise<boolean> {
    const expiry = await this.records.expiryAt(key.slice(this.#prefix.length));
    if (expiry === undefined) return false;
    const { completion, fileId } = expiry;
    // none: the entry of an owner with no files left
    const wasThere = fileId !== undefined && (await this.purge.removedFile(completion, fileId));
    await this.#endedIfEmpty(completion);
    // last: it is what a sweep cut short finds the rest by
    await this.#client.delete(key);
    if (fileId === undefined) return false;
    // the file may have been saved again meanwhile, and its save have counted on the entry it found there
    // (a sweep that dies here, or whose look fails, leaves such a file without its entry: `Erasure.md` names it)
    const object = fileKeyOf(segmentOf(completion.tenantId), segmentOf(fileId));
    const again = await this.records.storedAt(object);
    if (again?.ownerId === completion.ownerId)
      await this.#whileMarked(completion, (at) => this.#indexedExpiry(at, again));
    return wasThere;
  }

  /**
   * The owner's completion ended when it has no file left. A save that lands as its mark goes finds no completion to age
   * its file from: so the index is looked at once more after the mark went, and the completion put back for a file that
   * is there — by a later sweep, when this one dies before it.
   */
  async #endedIfEmpty(completion: FileOwnerCompletion): Promise<void> {
    if (!(await this.purge.hasFiles(completion))) {
      await this.purge.endCompletion(completion);
      if (!(await this.purge.hasFiles(completion))) return;
    } else if ((await this.records.markOf(completion)) !== undefined) return;
    await this.markCompleted(completion);
    // the file may have gone meanwhile, by a purge that found no mark to remove
    if (!(await this.purge.hasFiles(completion))) await this.purge.endCompletion(completion);
  }

  /**
   * The index is read whole (its keys sort by owner, not by time), an owner at a time: the newest
   * file of an owner decides, an owner with a completion mark is the sweep's by ttl, this one's only once its tree is gone.
   */
  deleteOrphans(sweep: FileOrphanSweep): Promise<number> {
    return this.#pastRefused((sweeps) => sweeps.#orphans(sweep));
  }

  async #orphans(sweep: FileOrphanSweep): Promise<number> {
    let removed = 0;
    const look = this.pauses.orphans.look(sweep.maxRetryPause);
    let current: OwnerEntry | undefined;
    const settle = async (): Promise<void> => {
      if (current === undefined) return;
      const last = current;
      current = undefined;
      await look.past(`${last.entry.tenant}/${last.entry.owner}`, () => settled(last));
    };
    const settled = async ({ key, entry, newest }: OwnerEntry): Promise<void> => {
      if (newest >= sweep.createdBefore.getTime()) return;
      const owner = await this.records.ownerOf(key.slice(this.#prefix.length), entry);
      if (owner === undefined) return;
      const isCompleted = (await this.records.markOf(owner)) !== undefined;
      if (!(await isOrphan(owner, isCompleted, sweep))) return;
      removed += (await this.purge.purgeOwner(owner)).files.size;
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
    look.end();
    return removed;
  }
}
