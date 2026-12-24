import { localDiskErasing, localDiskProbing } from "./local-disk-erase.js";
import { FILE_DATA_MAP } from "./service-data-maps.js";
import { fileConflict } from "../files/file-errors.js";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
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
  type StoredCompletion,
} from "./local-disk-completions.js";

/** A name of a folder or a file for any text: its SHA-256, so no id reaches a path. */
const nameOf = (text: string): string => createHash("sha256").update(text).digest("hex");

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
    await mkdir(tenant, { recursive: true });
    const base = join(tenant, nameOf(file.fileId));
    const stored: StoredMetadata = { ...metadataOf(file), createdAt: file.createdAt.toISOString() };
    // the bytes under their own digest: a save that lost never reads as another's
    await this.#placed(`${base}.${file.sha256}.bin`, file.bytes);
    if (!(await this.#placed(`${base}.json`, JSON.stringify(stored)))) {
      const other = await this.findMetadata(file);
      if (other !== undefined && !isSameFile(other, file))
        throw fileConflict({ fileId: file.fileId });
    }
  }

  async findBytes(key: FileKey): Promise<Uint8Array | undefined> {
    const found = await this.findMetadata(key);
    if (found === undefined) return undefined;
    return this.#read(`${this.#baseOf(key)}.${found.sha256}.bin`);
  }

  async findMetadata(key: FileKey): Promise<FileMetadata | undefined> {
    const text = await this.#read(`${this.#baseOf(key)}.json`);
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
    const files = await this.#all();
    let removed = 0;
    for (const completion of await completionsIn(this.folder)) {
      const owned = files.filter(
        (file) => file.tenantId === completion.tenantId && file.ownerId === completion.ownerId,
      );
      let kept = owned.length;
      for (const file of owned)
        if (isFileExpired(file, completion, sweep)) {
          await this.#remove(file);
          kept -= 1;
          removed += 1;
        }
      if (kept === 0) await rm(completionPathOf(this.folder, completion), { force: true });
    }
    return removed;
  }

  async deleteOrphans(sweep: FileOrphanSweep): Promise<number> {
    const completed = new Set(
      (await completionsIn(this.folder)).map((owner) => `${owner.tenantId}\u0000${owner.ownerId}`),
    );
    const files = await this.#all();
    const orphans = await orphanOwnersOf(
      files,
      (owner) => completed.has(`${owner.tenantId}\u0000${owner.ownerId}`),
      sweep,
    );
    const gone = files.filter((file) =>
      orphans.some((o) => o.tenantId === file.tenantId && o.ownerId === file.ownerId),
    );
    for (const owner of orphans) await this.deleteByOwner(owner);
    return gone.length;
  }

  async deleteByOwner(owner: FileOwner): Promise<void> {
    for (const file of await this.#all())
      if (file.tenantId === owner.tenantId && file.ownerId === owner.ownerId)
        await this.#remove(file);
    await rm(completionPathOf(this.folder, owner), { force: true });
  }

  async deleteFile(file: FileKey & FileOwner): Promise<void> {
    const kept = await this.findMetadata(file);
    if (kept?.ownerId === file.ownerId) await this.#remove(kept);
  }

  /** Executes the data map's erasure (#1471, ADR-0037): a tenant's files whole, else those of the scope's trees (a file is its root execution's). */
  readonly eraseData = localDiskErasing(
    () => this.#all(),
    (owner) => this.deleteByOwner(owner),
  );

  /** For each of a page of ended trees, whether the folder holds a file of it (#1689): one reading of the trees' tenants. */
  readonly holdsDataOfEach = localDiskProbing((tenants) => this.#all(tenants));

  /** Whether the folder holds a file of an ended tree (#1689). */
  readonly holdsDataOf = async (tree: ProbedTree): Promise<boolean> =>
    (await this.holdsDataOfEach([tree]))[0] !== false;

  /** One file removed: its metadata first (a file is gone once it is), then every bytes file of its id. */
  async #remove(file: FileMetadata): Promise<void> {
    const tenant = join(this.folder, nameOf(file.tenantId));
    const base = nameOf(file.fileId);
    await rm(join(tenant, `${base}.json`), { force: true });
    for (const name of await this.#names(tenant))
      if (name.startsWith(`${base}.`)) await rm(join(tenant, name), { force: true });
  }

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

  async #read(path: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await readFile(path));
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  /** Every file's metadata: every tenant's, or those of `only`. */
  async #all(only?: ReadonlySet<string>): Promise<readonly FileMetadata[]> {
    const tenants =
      only === undefined ? await this.#names(this.folder) : [...only].map((id) => nameOf(id));
    const found: FileMetadata[] = [];
    for (const tenant of tenants.filter((name) => name !== COMPLETED_OWNERS)) {
      for (const name of await this.#names(join(this.folder, tenant))) {
        if (!name.endsWith(".json")) continue;
        const text = await this.#read(join(this.folder, tenant, name));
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
