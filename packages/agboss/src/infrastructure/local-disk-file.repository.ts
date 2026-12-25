import {
  isRealDirectory,
  localDiskErasing,
  localDiskProbing,
  markOwnerFile,
  readRegularFile,
  removeOwnerIndex,
  removeStoredFile,
} from "./local-disk-erase.js";
import { FILE_DATA_MAP } from "./service-data-maps.js";
import { fileConflict } from "../files/file-errors.js";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Injectable } from "../components/decorators.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { areStoragesRead, OBJECT_SETTINGS, type ResolvedSettings } from "../storage/settings.js";
import {
  FileRepository,
  isSameFile,
  isFileExpired,
  orphanOwnersOf,
  metadataOf,
  type FileKey,
  type FileMetadata,
  type FileOwner,
  type FileOrphanSweep,
  type FileOwnerCompletion,
  type FileSweep,
  type NewFile,
} from "./file.repository.js";
import type { StoreDescriptor } from "./execution-lease.repository.js";
import type { ProbedTree } from "./tree-data-probe.js";
import { isMissing, isTaken, parsedOf, type StoredMetadata } from "./local-disk-metadata.js";
import {
  COMPLETED_OWNERS,
  completionPathOf,
  completionsIn,
  removeCompletions,
  removeCutWrites,
  type StoredCompletion,
} from "./local-disk-completions.js";

/** A name of a folder or a file for any text: its SHA-256, so no id reaches a path. */
const nameOf = (text: string): string => createHash("sha256").update(text).digest("hex");
const ownerKeyOf = (owner: FileOwner): string => `${owner.tenantId}\u0000${owner.ownerId}`;

/**
 * The files in a folder of one host (#859, `LocalDiskDriver({ directory })` of the application's
 * `@ObjectStorage`): a folder per tenant,
 * two files per file — its bytes, then its metadata, each written whole under a temporary name and
 * linked into place (a link never replaces: of two saves of one id one is kept, the other compared
 * with it). A file is there once its metadata is. Single-host: `[a2a.file-store-not-shared]` when
 * leases are shared and files are large.
 */
@Injectable({ deps: [OBJECT_SETTINGS] })
export class LocalDiskFileRepository extends FileRepository {
  /** What the store keeps of a person (#1470, ADR-0037). */
  static readonly dataMap = FILE_DATA_MAP;

  static override readonly store: StoreDescriptor = { backend: "local-disk" };

  /** The folder the files are kept in. */
  readonly folder: string;

  constructor(settings?: ResolvedSettings) {
    super();
    if (settings === undefined)
      throw new ConfigError.Option({
        message:
          "LocalDiskFileRepository needs the application's @ObjectStorage({ driver: LocalDiskDriver({ directory }) }) — the folder the files are kept in",
      });
    if (settings.kind !== "local-disk")
      throw new ConfigError.Option({
        message: `LocalDiskFileRepository is on the object storage's ${settings.kind} driver, not LocalDiskDriver`,
      });
    const folder: unknown = settings.directory;
    if (typeof folder !== "string" || folder === "")
      throw new ConfigError.Option({
        message: "LocalDiskDriver needs a directory: string — the folder the files are kept in",
      });
    this.folder = folder;
  }

  async ping(): Promise<void> {
    // a process that only reads makes no folder (#1849): one that is not there is told as such
    if (!areStoragesRead()) await mkdir(this.folder, { recursive: true });
    await stat(this.folder);
  }

  async save(file: NewFile): Promise<void> {
    const kept = await this.findMetadata(file);
    if (kept !== undefined) {
      if (!isSameFile(kept, file)) throw fileConflict({ fileId: file.fileId });
      return;
    }
    const tenant = join(this.folder, nameOf(file.tenantId));
    const marker = await markOwnerFile(this.folder, file);
    const base = join(tenant, nameOf(file.fileId));
    const stored: StoredMetadata = { ...metadataOf(file), createdAt: file.createdAt.toISOString() };
    await this.#placed(`${base}.${file.sha256}.bin`, file.bytes);
    if (!(await this.#placed(`${base}.json`, JSON.stringify(stored)))) {
      const other = await this.findMetadata(file);
      if (other !== undefined && other.ownerId !== file.ownerId) await rm(marker, { force: true });
      if (other !== undefined && !isSameFile(other, file))
        throw fileConflict({ fileId: file.fileId });
    }
  }

  async findBytes(key: FileKey): Promise<Uint8Array | undefined> {
    const found = await this.findMetadata(key);
    if (found === undefined) return undefined;
    return readRegularFile(`${this.#baseOf(key)}.${found.sha256}.bin`);
  }

  async findMetadata(key: FileKey): Promise<FileMetadata | undefined> {
    const text = await readRegularFile(`${this.#baseOf(key)}.json`);
    if (text === undefined) return undefined;
    const found = parsedOf(Buffer.from(text).toString("utf8"));
    return found.tenantId === key.tenantId && found.fileId === key.fileId ? found : undefined;
  }

  async markOwnerCompleted(completion: FileOwnerCompletion): Promise<void> {
    await mkdir(join(this.folder, COMPLETED_OWNERS), { recursive: true });
    const stored: StoredCompletion = {
      ...completion,
      completedAt: completion.completedAt.toISOString(),
    };
    // linked into place, never replacing: the first moment is kept
    await this.#placed(completionPathOf(this.folder, completion), JSON.stringify(stored));
  }

  async deleteExpired(sweep: FileSweep): Promise<number> {
    await removeCutWrites(this.folder, sweep.now);
    const files = await this.#all();
    let removed = 0;
    for (const completion of await completionsIn(this.folder)) {
      const owned = files.filter(
        (file) => file.tenantId === completion.tenantId && file.ownerId === completion.ownerId,
      );
      let kept = owned.length;
      for (const file of owned)
        if (isFileExpired(file, completion, sweep)) {
          await removeStoredFile(this.folder, file);
          kept -= 1;
          removed += 1;
        }
      if (kept === 0) await rm(completionPathOf(this.folder, completion), { force: true });
    }
    return removed;
  }

  async deleteOrphans(sweep: FileOrphanSweep): Promise<number> {
    const completed = new Set((await completionsIn(this.folder)).map(ownerKeyOf));
    const files = await this.#all();
    const orphans = await orphanOwnersOf(files, (owner) => completed.has(ownerKeyOf(owner)), sweep);
    const goneOwners = new Set(orphans.map(ownerKeyOf));
    const gone = files.filter((file) => goneOwners.has(ownerKeyOf(file)));
    for (const owner of orphans) await this.deleteByOwner(owner);
    return gone.length;
  }

  async deleteByOwner(owner: FileOwner): Promise<void> {
    for (const file of await this.#all(new Set([owner.tenantId])))
      if (file.ownerId === owner.ownerId) await removeStoredFile(this.folder, file);
    await removeOwnerIndex(this.folder, owner);
    // by its name: with what a write of it that died left
    await removeCompletions(this.folder, owner.tenantId, new Set([owner.ownerId]));
  }

  async deleteFile(file: FileKey & FileOwner): Promise<void> {
    const kept = await this.findMetadata(file);
    if (kept?.ownerId === file.ownerId) await removeStoredFile(this.folder, kept);
  }

  /** Executes the data map's erasure (#1471, ADR-0037): a tenant's files whole, else those of the scope's trees (a file is its root execution's). */
  readonly eraseData = localDiskErasing(this, (only) => this.#all(only));

  /** For each of a page of ended trees, whether the folder holds a file of it (#1689): one reading of the trees' tenants. */
  readonly holdsDataOfEach = localDiskProbing((tenants) => this.#all(tenants));

  /** Whether the folder holds a file of an ended tree (#1689). */
  readonly holdsDataOf = async (tree: ProbedTree): Promise<boolean> =>
    (await this.holdsDataOfEach([tree]))[0] !== false;

  #baseOf(key: FileKey): string {
    return join(this.folder, nameOf(key.tenantId), nameOf(key.fileId));
  }

  /** Writes `content` at `path` unless a file is there: `false` when one was. */
  async #placed(path: string, content: Uint8Array | string): Promise<boolean> {
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, content, { flag: "wx" });
    try {
      await link(temporary, path);
      return true;
    } catch (error) {
      if (isTaken(error)) return false;
      throw error;
    } finally {
      await unlink(temporary);
    }
  }

  /** Every file's metadata: every tenant's, or those of `only`. */
  async #all(only?: ReadonlySet<string>): Promise<readonly FileMetadata[]> {
    const tenants =
      only === undefined ? await this.#names(this.folder) : [...only].map((id) => nameOf(id));
    const found: FileMetadata[] = [];
    for (const tenant of tenants.filter((name) => name !== COMPLETED_OWNERS)) {
      const tenantDir = join(this.folder, tenant);
      if (!(await isRealDirectory(tenantDir))) continue;
      for (const name of await this.#names(tenantDir)) {
        if (!name.endsWith(".json")) continue;
        const text = await readRegularFile(join(tenantDir, name));
        if (text !== undefined) found.push(parsedOf(Buffer.from(text).toString("utf8")));
      }
    }
    return found;
  }

  async #names(folder: string): Promise<readonly string[]> {
    try {
      return await readdir(folder);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }
}
