import type { ProbedTree } from "../tree-data-probe.js";
import type { DataMap } from "../data-map.js";
import { FILE_DATA_MAP } from "../service-data-maps.js";
import { StoreError, StoreErrorKind } from "../../core/error-families/store-errors.js";
import { fileConflict } from "../../files/file-errors.js";
import { Injectable } from "../../components/decorators.js";
import { OBJECT_SETTINGS, type ResolvedSettings } from "../../storage/settings.js";
import {
  FileRepository,
  isSameFile,
  metadataOf,
  type FileKey,
  type FileMetadata,
  type FileOwner,
  type FileOrphanSweep,
  type FileOwnerCompletion,
  type FileSweep,
  type NewFile,
} from "../file.repository.js";
import { Clock } from "../clock.js";
import type { StoreDescriptor } from "../execution-lease.repository.js";
import { ErasureKind, type ErasureTarget, type StoreErasure } from "../execution-erasure.js";
import { S3Client } from "./s3-client.js";
import { S3FileErasure } from "./s3-erasure.js";
import { S3FileSweeps } from "./s3-file-sweeps.js";
import { S3OwnerPurge } from "./s3-owner-purge.js";
import { S3FileRecords } from "./s3-records.js";
import { locationOf } from "./s3-file-location.js";
import {
  entryBodyOf,
  fileBytesOf,
  fileKeyOf,
  indexKeyOf,
  objectBodyOf,
  segmentOf,
  type StoredMetadata,
} from "./s3-file-layout.js";

/**
 * The files in an S3 bucket (#859): one object per file — its metadata, then its bytes
 * (`s3-a2a-file-layout.ts`) — written only when absent (`If-None-Match: *`, so of two saves one is kept and the other
 * compared with it), and one small object per save in its owner's index,
 * `owners/<tenant>/<owner>/<saved at>/<file>` (its body the owner), written before the file and what the sweep lists — every
 * key within S3's limits for every valid id (#904). Every instance reaches the
 * bucket: the store for files above 256 KB on shared leases. Pure `fetch` and Signature Version 4;
 * an S3-compatible store on the driver's `endpoint`. The bucket's own lifecycle rules are a safety net, never
 * the retention.
 */
@Injectable({ deps: [Clock, OBJECT_SETTINGS] })
export class S3FileRepository extends FileRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap: DataMap = FILE_DATA_MAP;

  static override readonly store: StoreDescriptor = { backend: "s3" };

  readonly #client: S3Client;
  readonly #prefix: string;
  readonly #records: S3FileRecords;
  readonly #sweeps: S3FileSweeps;
  readonly #purge: S3OwnerPurge;
  readonly #erasure: S3FileErasure;

  constructor(
    clock: Clock,
    settings: ResolvedSettings | undefined,
    fetcher: typeof fetch = fetch,
    environment: NodeJS.ProcessEnv = process.env,
  ) {
    super();
    const location = locationOf(settings);
    this.#client = new S3Client(location, clock, fetcher, environment);
    this.#prefix = location.prefix;
    this.#records = new S3FileRecords(this.#client, this.#prefix);
    this.#purge = new S3OwnerPurge(this.#records);
    this.#sweeps = new S3FileSweeps(this.#records, this.#purge, clock);
    this.#erasure = new S3FileErasure(this.#records, this.#purge, clock);
  }

  ping(): Promise<void> {
    return this.#client.ping();
  }

  async save(file: NewFile): Promise<void> {
    const stored: StoredMetadata = { ...metadataOf(file), createdAt: file.createdAt.toISOString() };
    const body = objectBodyOf(stored, file.bytes);
    // the index before the file: a save that dies in the middle leaves an entry, never bytes no erasure finds (#1400)
    await this.#indexed(file);
    const isNew = await this.#client.putIfAbsent(`${this.#prefix}${fileKey(file)}`, body, {});
    const kept = isNew ? file : await this.findMetadata(file);
    // removed since the bucket said it was there, by an erasure perhaps: never a success with no file, and never
    // written again here — whoever saves it again does so under its execution's lease, which an erased tree has not
    if (kept === undefined)
      throw StoreError.of(StoreErrorKind.ObjectStorage, {
        message:
          "the file was removed while it was saved again: nothing is kept of it, save it again if its execution still runs",
      });
    if (!isSameFile(kept, file)) throw fileConflict({ fileId: file.fileId });
    // and again after it: an erasure between the two took the entry, not the file
    await this.#indexed(kept);
    // a ttl of its own after the owner completed: the kept file's, indexed by when it is up (#1400)
    await this.#sweeps.indexPostCompletionExpiry(kept);
  }

  /** The entry of a file in its owner's index, written when it is not there. */
  async #indexed(file: FileMetadata): Promise<void> {
    await this.#client.putIfAbsent(`${this.#prefix}${indexKeyOf(file)}`, entryBodyOf(file), {});
  }

  async findBytes(key: FileKey): Promise<Uint8Array | undefined> {
    const body = await this.#client.get(`${this.#prefix}${fileKey(key)}`);
    return body === undefined ? undefined : fileBytesOf(body);
  }

  async findMetadata(key: FileKey): Promise<FileMetadata | undefined> {
    const stored = await this.#records.storedAt(fileKey(key));
    if (stored === undefined) return undefined;
    return metadataOf({ ...stored, createdAt: new Date(stored.createdAt) });
  }

  markOwnerCompleted(completion: FileOwnerCompletion): Promise<void> {
    return this.#sweeps.markCompleted(completion);
  }

  deleteExpired(sweep: FileSweep): Promise<number> {
    return this.#sweeps.deleteExpired(sweep);
  }

  deleteOrphans(sweep: FileOrphanSweep): Promise<number> {
    return this.#sweeps.deleteOrphans(sweep);
  }

  async deleteByOwner(owner: FileOwner): Promise<void> {
    await this.#purge.purgeOwner(owner);
  }

  async deleteFile(file: FileKey & FileOwner): Promise<void> {
    await this.#purge.removedFile(file, file.fileId);
  }

  /** Whether the bucket holds a file of an ended tree (#1689): one owned by an execution of the tree, one listing per execution. */
  async holdsDataOf(tree: ProbedTree): Promise<boolean> {
    for (const ownerId of new Set([tree.rootExecutionId, ...tree.executionIds]))
      if (await this.#purge.hasFiles({ tenantId: tree.tenantId, ownerId })) return true;
    return false;
  }

  /**
   * Executes the data map's erasure for the scope (#1471, ADR-0037): a tenant's files whole, else the files of
   * the scope's trees (a file is owned by its root execution), the ones a save that died left out of the index too.
   * It fails where an answer shows that a file may stay: a delete that only hides the object, a listing that is not
   * whole, a file whose owner cannot be read (the rest is erased first, and the failure names each). An object an uploader still PUTs after this call is out of reach (the
   * report says so).
   */
  async eraseData(target: ErasureTarget): Promise<StoreErasure> {
    const { scope } = target;
    // asked first, so that a bucket that keeps versions hides none of the files it would keep
    await this.#erasure.probe();
    const files =
      scope.kind === ErasureKind.Tenant
        ? await this.#erasure.erasedTenant(scope.tenantId)
        : await this.#erasure.erasedOwners(scope.tenantId, (await target.keys()).roots);
    return { erased: { files }, tombstoned: {}, cleared: {}, notSelected: [] };
  }
}

/** A file's object, below the prefix. */
const fileKey = (key: FileKey): string => fileKeyOf(segmentOf(key.tenantId), segmentOf(key.fileId));
