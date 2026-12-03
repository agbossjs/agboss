import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hashOf, MANIFEST_FILE, type SkillsManifest } from "./manifest.js";
import { filesUnder, type SkillFile } from "./source.js";
import { SkillsSyncStatus } from "./status.js";
import { apiLineOf, compareVersions } from "./versions.js";

/**
 * What a sync would do to one skill folder (#305, #999), read from the folder, its manifest and the
 * source — nothing written. Versions are compared as versions, then revisions:
 *
 * - the folder is for an older `agboss` (or a manifest that is no version, another API line, an older
 *   revision): replaced;
 * - for a newer `agboss` than the project's: kept, `newer-than-core`;
 * - the same version at a newer revision: kept when its own hashes hold (`verified`), when it is a
 *   complete install that carries no hashes (`unverified`), and kept with a flag when its files no
 *   longer match its hashes (`corrupt`); an unhashed install that lacks a file is replaced;
 * - the same version and revision: a missing file or a sha256 mismatch repairs that file.
 */

/** Why a plan keeps what is on disk. */
export enum Kept {
  /** A newer revision of this version whose files match its manifest's hashes. */
  Verified = "verified",
  /** A complete newer revision with no hashes to check it by. */
  Unverified = "unverified",
  /** A newer revision with a file that does not match its manifest's hash: not repaired, said. */
  Corrupt = "corrupt",
  /** Skills of a newer `agboss` than the project's. */
  NewerThanCore = "newer-than-core",
}

export interface SyncPlan {
  readonly status:
    | SkillsSyncStatus.Current
    | SkillsSyncStatus.Installed
    | SkillsSyncStatus.Updated
    | SkillsSyncStatus.Repaired
    | SkillsSyncStatus.Preserved;
  /** The files to write (all on install and update, the damaged ones on repair, none when preserved). */
  readonly written: readonly string[];
  /** The old manifest's files the source no longer has. */
  readonly removed: readonly string[];
  /** Managed files whose content differs from what the manifest says was written. */
  readonly edited: readonly string[];
  /** Files in the folder that no manifest ever listed: the project's own, kept. */
  readonly unmanaged: readonly string[];
  /** Set exactly when the status is `Preserved`. */
  readonly kept?: Kept;
  /** The files of a `Corrupt` revision that do not match their hashes. */
  readonly corrupt: readonly string[];
}

/** What the sync is for: the source's version and skills revision. */
export interface PlanSource {
  readonly version: string;
  readonly revision: number;
}

/** A file as git may check it out on Windows (`core.autocrlf`): CRLF read as the LF it was written with. */
const lfOf = (text: string): string => text.replaceAll("\r\n", "\n");

/** The hash of a file in the folder; undefined when it is not there. */
const diskHashOf = (folder: string, path: string): string | undefined => {
  const file = join(folder, path);
  return existsSync(file) ? hashOf(lfOf(readFileSync(file, "utf8"))) : undefined;
};

/** The files at the same version that are missing or differ from the source. */
const damagedOf = (target: string, files: readonly SkillFile[]): string[] =>
  files
    .filter((file) => diskHashOf(target, file.path) !== hashOf(file.content))
    .map((file) => file.path);

/** The manifest's files that are missing or differ from the manifest's hash. */
const mismatchesOf = (target: string, hashes: Readonly<Record<string, string>>): string[] =>
  Object.entries(hashes)
    .filter(([path, hash]) => diskHashOf(target, path) !== hash)
    .map(([path]) => path);

/** What to do with a manifest that claims another version or revision than the source. */
type Verdict = "replace" | "same" | Kept;

function verdictOf(
  target: string,
  manifest: SkillsManifest,
  files: readonly SkillFile[],
  source: PlanSource,
): { readonly verdict: Verdict; readonly corrupt: readonly string[] } {
  const order = compareVersions(manifest.version, source.version);
  if (order === undefined || order < 0) return { verdict: "replace", corrupt: [] };
  if (order > 0) return { verdict: Kept.NewerThanCore, corrupt: [] };
  if (manifest.apiLine !== apiLineOf(source.version)) return { verdict: "replace", corrupt: [] };
  if (manifest.revision < source.revision) return { verdict: "replace", corrupt: [] };
  if (manifest.revision === source.revision) return { verdict: "same", corrupt: [] };
  if (manifest.files === undefined) {
    const isComplete = files.every((file) => existsSync(join(target, file.path)));
    return { verdict: isComplete ? Kept.Unverified : "replace", corrupt: [] };
  }
  const corrupt = mismatchesOf(target, manifest.files);
  return { verdict: corrupt.length === 0 ? Kept.Verified : Kept.Corrupt, corrupt };
}

/** The plan for the folder `target`, its manifest (if any) and the source's `files`. */
export function planSync(
  target: string,
  manifest: SkillsManifest | undefined,
  files: readonly SkillFile[],
  source: PlanSource,
): SyncPlan {
  const managed = manifest?.files ?? {};
  const sourcePaths = new Set(files.map((file) => file.path));
  const onDisk = filesUnder(target).filter((path) => path !== MANIFEST_FILE);
  const edited = Object.entries(managed)
    .filter(([path, hash]) => {
      const found = diskHashOf(target, path);
      return found !== undefined && found !== hash;
    })
    .map(([path]) => path);
  const removed = Object.keys(managed).filter((path) => !sourcePaths.has(path));
  const unmanaged = onDisk.filter((path) => !(path in managed) && !sourcePaths.has(path));
  const all = files.map((file) => file.path);
  const base = { removed, edited, unmanaged, corrupt: [] };
  if (manifest === undefined) return { status: SkillsSyncStatus.Installed, written: all, ...base };
  const { verdict, corrupt } = verdictOf(target, manifest, files, source);
  if (verdict === "replace") return { status: SkillsSyncStatus.Updated, written: all, ...base };
  if (verdict !== "same")
    // what a newer revision keeps is its own: nothing is written, removed or called an edit
    return {
      status: SkillsSyncStatus.Preserved,
      written: [],
      removed: [],
      edited: [],
      unmanaged: [],
      kept: verdict,
      corrupt,
    };
  const damaged = damagedOf(target, files);
  const status =
    damaged.length === 0 && removed.length === 0
      ? SkillsSyncStatus.Current
      : SkillsSyncStatus.Repaired;
  return { status, written: damaged, ...base };
}
