import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StoreError } from "../core/error-families/store-errors.js";
import { ErasureKind, type ErasureTarget, type StoreErasure } from "./execution-erasure.js";
import type { FileMetadata, FileOwner } from "./file.repository.js";
import { removeCompletions } from "./local-disk-completions.js";
import { isMissing, isTaken, parsedOf } from "./local-disk-metadata.js";
import type { ProbedTree } from "./tree-data-probe.js";
import { UnreadableRecords } from "./unreadable-records.js";

/** Folder inside each tenant directory holding zero-byte file markers per owner. */
export const OWNERS_DIR = "owners";

/** SHA-256 hex digest name: never a prefix of another name, never contains path separators or dots. */
const DIGEST_NAME = /^[0-9a-f]{64}$/;

const nameOf = (text: string): string => createHash("sha256").update(text).digest("hex");

const namesIn = (dir: string): Promise<readonly string[]> =>
  readdir(dir).catch((error: unknown) => {
    // Stryker disable next-line ArrayDeclaration: equivalent — sentinel string never matches digest or file-extension checks
    if (isMissing(error)) return [];
    throw error;
  });

/** True only for a real directory, never a symlink or missing path. */
export async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

type Ownership = "missing" | "own" | "other";

/** Reads a regular file without following symlinks; `undefined` when missing, throws on symlinks/non-files/read errors. */
export async function readRegularFile(path: string): Promise<Uint8Array | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile())
      throw new StoreError.UnreadableRecord({
        record: "a2a file metadata",
        ids: path,
        fields: "(not a regular file)",
      });
    return new Uint8Array(await readFile(path));
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** Checks metadata ownership without following symlinks; non-missing errors and non-regular files throw. */
async function ownershipOf(metaPath: string, ownerId: string): Promise<Ownership> {
  const bytes = await readRegularFile(metaPath);
  if (bytes === undefined) return "missing";
  return parsedOf(Buffer.from(bytes).toString("utf8")).ownerId === ownerId ? "own" : "other";
}

/** True if another real owner directory under `ownersDir` holds a marker for `fileHash` (never following symlinks). */
async function otherOwnerHasMarker(
  ownersDir: string,
  myOwnerHash: string,
  fileHash: string,
): Promise<boolean> {
  for (const otherHash of await namesIn(ownersDir)) {
    if (otherHash === myOwnerHash || !DIGEST_NAME.test(otherHash)) continue;
    const otherDir = join(ownersDir, otherHash);
    if (!(await isRealDirectory(otherDir))) continue;
    try {
      await lstat(join(otherDir, fileHash));
      return true;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return false;
}

/** Creates a zero-byte owner marker atomically so an interrupted save can still be erased by owner; returns its path. */
export async function markOwnerFile(
  folder: string,
  file: Pick<FileMetadata, "tenantId" | "ownerId" | "fileId">,
): Promise<string> {
  const ownerDir = join(folder, nameOf(file.tenantId), OWNERS_DIR, nameOf(file.ownerId));
  await mkdir(ownerDir, { recursive: true });
  const marker = join(ownerDir, nameOf(file.fileId));
  try {
    await writeFile(marker, "", { flag: "wx" });
  } catch (error) {
    if (!isTaken(error)) throw error;
  }
  return marker;
}

/** Removes one owner marker file if present. */
export const removeOwnerMarker = (
  folder: string,
  file: Pick<FileMetadata, "tenantId" | "ownerId" | "fileId">,
): Promise<void> =>
  rm(join(folder, nameOf(file.tenantId), OWNERS_DIR, nameOf(file.ownerId), nameOf(file.fileId)), {
    force: true,
  });

/** Removes one file's metadata, every bytes file of its id, and its owner marker. */
export async function removeStoredFile(folder: string, file: FileMetadata): Promise<void> {
  const tenant = join(folder, nameOf(file.tenantId));
  const base = nameOf(file.fileId);
  await rm(join(tenant, `${base}.json`), { force: true });
  for (const name of await namesIn(tenant))
    if (name.startsWith(`${base}.`)) await rm(join(tenant, name), { force: true });
  await removeOwnerMarker(folder, file);
}

/** Removes a tenant's entire folder if it is a real directory (never following symlinks). */
async function removeTenantFolder(folder: string, tenantId: string): Promise<void> {
  const tenantDir = join(folder, nameOf(tenantId));
  if (await isRealDirectory(tenantDir)) await rm(tenantDir, { recursive: true, force: true });
}

/** Removes every file entry for `fileHash` in `tenantDir`. */
async function removeFileEntries(tenantDir: string, fileHash: string): Promise<void> {
  for (const name of await namesIn(tenantDir))
    if (name.startsWith(`${fileHash}.`)) await rm(join(tenantDir, name), { force: true });
}

/** Removes one marker's file entries when owned (or unowned with no other owner marker); keeps it on error. */
async function removeOneIndexed(
  tenantDir: string,
  ownersDir: string,
  myOwnerHash: string,
  ownerId: string,
  fileHash: string,
): Promise<boolean> {
  const ownership = await ownershipOf(join(tenantDir, `${fileHash}.json`), ownerId);
  // Stryker disable next-line BooleanLiteral: equivalent — the sole caller (`unreadable.past`) checks only whether the result is `undefined` (a throw)
  if (ownership === "other") return true;
  if (ownership === "missing" && (await otherOwnerHasMarker(ownersDir, myOwnerHash, fileHash)))
    // Stryker disable next-line BooleanLiteral: equivalent — the sole caller (`unreadable.past`) checks only whether the result is `undefined` (a throw)
    return true;
  await removeFileEntries(tenantDir, fileHash);
  // Stryker disable next-line BooleanLiteral: equivalent — the sole caller (`unreadable.past`) checks only whether the result is `undefined` (a throw)
  return true;
}

/** Removes every file referenced by an owner's index (including interrupted writes with no metadata), never following symlinks. */
export async function removeOwnerIndex(folder: string, owner: FileOwner): Promise<void> {
  const tenantDir = join(folder, nameOf(owner.tenantId));
  if (!(await isRealDirectory(tenantDir))) return;
  const ownersDir = join(tenantDir, OWNERS_DIR);
  if (!(await isRealDirectory(ownersDir))) return;
  const myOwnerHash = nameOf(owner.ownerId);
  const ownerDir = join(ownersDir, myOwnerHash);
  if (!(await isRealDirectory(ownerDir))) return;
  const unreadable = new UnreadableRecords();
  let keptMarker = false;
  for (const fileHash of await namesIn(ownerDir)) {
    if (!DIGEST_NAME.test(fileHash)) {
      keptMarker = true;
      continue;
    }
    const done = await unreadable.past(() =>
      removeOneIndexed(tenantDir, ownersDir, myOwnerHash, owner.ownerId, fileHash),
    );
    if (done === undefined) keptMarker = true;
    else await rm(join(ownerDir, fileHash), { force: true });
  }
  if (!keptMarker) await rm(ownerDir, { recursive: true, force: true });
  unreadable.check();
}

/**
 * The erasure and the tree-data probe of the local-disk file store (#1471, #1689), over its listing of a tenant's files: a file
 * is owned by its root execution (or an attempt of it), so a scope's trees and a tree's executions select its files.
 */

/** The data map's erasure: a tenant's folder whole, else those of the scope's trees (and any interrupted writes under them). */
export const localDiskErasing =
  (
    store: { readonly folder: string; deleteByOwner(owner: FileOwner): Promise<void> },
    all: (only: ReadonlySet<string>) => Promise<readonly FileMetadata[]>,
  ) =>
  async (target: ErasureTarget): Promise<StoreErasure> => {
    const { scope } = target;
    const roots =
      scope.kind === ErasureKind.Tenant ? undefined : new Set((await target.keys()).roots);
    const mine = (await all(new Set([scope.tenantId]))).filter(
      (file) =>
        file.tenantId === scope.tenantId && (roots === undefined || roots.has(file.ownerId)),
    );
    if (roots === undefined) {
      await removeTenantFolder(store.folder, scope.tenantId);
    } else {
      for (const ownerId of new Set([...mine.map((file) => file.ownerId), ...roots]))
        await store.deleteByOwner({ tenantId: scope.tenantId, ownerId });
    }
    // an owner that kept no file has a completion too
    await removeCompletions(store.folder, scope.tenantId, roots);
    return { erased: { files: mine.length }, tombstoned: {}, cleared: {}, notSelected: [] };
  };

/** An execution of a tenant as one text: what a file's owner and a tree's executions are compared by. */
const ownerKeyOf = (tenantId: string, ownerId: string): string => `${tenantId}\u0000${ownerId}`;

/**
 * For each ended tree (#1689), whether the folder holds a file of it: one whose owner is an execution of the tree. The
 * files of the trees' tenants are read once for the whole page, after the call.
 */
export const localDiskProbing =
  (of: (tenants: ReadonlySet<string>) => Promise<readonly FileMetadata[]>) =>
  async (trees: readonly ProbedTree[]): Promise<readonly boolean[]> => {
    const files = await of(new Set(trees.map(({ tenantId }) => tenantId)));
    const owners = new Set(files.map((file) => ownerKeyOf(file.tenantId, file.ownerId)));
    return trees.map(({ tenantId, rootExecutionId, executionIds }) =>
      [rootExecutionId, ...executionIds].some((id) => owners.has(ownerKeyOf(tenantId, id))),
    );
  };
