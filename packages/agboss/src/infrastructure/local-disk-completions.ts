import { createHash } from "node:crypto";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { minutes } from "../units/index.js";
import type { FileOwner, FileOwnerCompletion } from "./file.repository.js";
import { parsedStoredJson } from "./stored-step.js";
import { StoredFileCompletion } from "./stored-file-schemas.js";

/** The folder of the owners' completion marks: not a tenant's. */
export const COMPLETED_OWNERS = "completed-owners";

/** A completion as kept on disk: its time as ISO 8601. */
export type StoredCompletion = Omit<FileOwnerCompletion, "completedAt"> & {
  readonly completedAt: string;
};

const isMissing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT";

const namesIn = (dir: string): Promise<readonly string[]> =>
  readdir(dir).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });

/** The owners of a store folder whose execution ended; what a write that died left beside them (`.tmp`) says nothing. */
export async function completionsIn(folder: string): Promise<readonly FileOwnerCompletion[]> {
  const dir = join(folder, COMPLETED_OWNERS);
  const names = (await namesIn(dir)).filter((name) => name.endsWith(".json"));
  const found: FileOwnerCompletion[] = [];
  for (const name of names) {
    const text = await readFile(join(dir, name), "utf8");
    const stored = parsedStoredJson({
      what: "file completion",
      text,
      schema: StoredFileCompletion,
    }) as StoredCompletion;
    found.push({ ...stored, completedAt: new Date(stored.completedAt) });
  }
  return found;
}

const nameOf = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The file of an owner's completion in a store folder: no id reaches a path. */
export const completionPathOf = (folder: string, owner: FileOwner): string =>
  join(folder, COMPLETED_OWNERS, `${nameOf(owner.tenantId)}.${nameOf(owner.ownerId)}.json`);

/**
 * The completions of a tenant's owners removed, or of all of them, whether they have a file or not: found by the names alone,
 * so one that cannot be read goes too, as does what a write that died left beside it.
 */
export async function removeCompletions(
  folder: string,
  tenantId: string,
  ownerIds: ReadonlySet<string> | undefined,
): Promise<void> {
  const dir = join(folder, COMPLETED_OWNERS);
  const owners = ownerIds && new Set([...ownerIds].map((ownerId) => nameOf(ownerId)));
  for (const name of await namesIn(dir)) {
    const [tenant, owner = ""] = name.split(".");
    if (tenant === nameOf(tenantId) && owners?.has(owner) !== false)
      await rm(join(dir, name), { force: true });
  }
}

/** Far longer than the write of one file takes: a temporary file older than this has no writer any more. */
const CUT_AFTER = minutes(30);

/** The time a regular file was written, in ms; none when missing or a symlink (never follows links). */
const writtenAt = async (path: string): Promise<number | undefined> => {
  try {
    const info = await lstat(path);
    return info.isFile() ? info.mtimeMs : undefined;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
};

/** True only for a real directory, never a plain file, symlink or missing path. */
const isRealDirectory = async (path: string): Promise<boolean> => {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
};

/** Removes the temporary files that a process which died in a write left in the store folder, among a tenant's files or the completions. */
export async function removeCutWrites(folder: string, now: Date): Promise<void> {
  for (const inside of await namesIn(folder)) {
    const dir = join(folder, inside);
    if (!(await isRealDirectory(dir))) continue;
    for (const name of (await namesIn(dir)).filter((each) => each.endsWith(".tmp"))) {
      const at = await writtenAt(join(dir, name));
      if (at !== undefined && now.getTime() - at > CUT_AFTER)
        await rm(join(dir, name), { force: true });
    }
  }
}
