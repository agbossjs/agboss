import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { LinkedPathError, linkedBelow } from "./containment.js";
import type { LinkOps } from "./link.js";
import { readManifest, type SkillsManifest } from "./manifest.js";
import { ownLinksOf, staysInside } from "./own-links.js";
import { planSync, type PlanSource, type SyncPlan } from "./plan.js";
import type { KeptFile, ReplaceOps } from "./replace.js";
import type { SkillFile } from "./source.js";
import { claudeLinkOf, skillFolderOf, SkillsWarningCode, type SkillsWarning } from "./status.js";

/**
 * The move of a 0.1.x project's skills (#983): a real, managed `.claude/skills/agboss/` becomes
 * `.agents/skills/agboss/`. The old folder is removed only after the new one is swapped in, so a
 * crash in between leaves both and the next run finishes. Its plan is made against its own
 * manifest, so `previous`, `edited` and `unmanaged` work as they always did.
 */

/** What stands at `.claude/skills/agboss`, as far as the move cares. */
export type Legacy =
  /** Nothing, a link or a file: the link step deals with it. */
  | { readonly kind: "other" }
  /** A real folder without a manifest: the user's, never touched. */
  | { readonly kind: "unmanaged" }
  /** A real folder with a manifest: the previous install. */
  | { readonly kind: "managed"; readonly folder: string; readonly manifest: SkillsManifest }
  /** A managed folder behind a link (`.claude` or `.claude/skills`): not moved through it (#1108). */
  | { readonly kind: "linked"; readonly parent: string };

/** Classifies the legacy path with `lstat`, so a link is not followed. */
export function legacyOf(root: string, name: string, ops: LinkOps): Legacy {
  const found = legacyAt(root, name, ops);
  if (found.kind !== "managed") return found;
  // a link in a parent folder: the move would act on the link's target, not on this project's folder
  for (const parent of [".claude", join(".claude", "skills")])
    if (ops.lstat(join(root, parent))?.isSymbolicLink() === true) return { kind: "linked", parent };
  return found;
}

function legacyAt(root: string, name: string, ops: LinkOps): Exclude<Legacy, { kind: "linked" }> {
  const folder = join(root, claudeLinkOf(name));
  const found = ops.lstat(folder);
  if (found === undefined || found.isSymbolicLink() || !found.isDirectory())
    return { kind: "other" };
  const manifest = readManifest(folder);
  return manifest === undefined ? { kind: "unmanaged" } : { kind: "managed", folder, manifest };
}

/**
 * The warning for a 0.1.x folder behind a link: only the move is refused (#1108). The skills in
 * `.agents/skills/agboss/` are still synced; the old folder is left as it is, and so is the link
 * step. The user makes the parent a real folder, or moves the folder by hand.
 */
export const linkedLegacyWarning = (parent: string, name: string): SkillsWarning => ({
  code: SkillsWarningCode.LinkBlocked,
  message: `${parent} is a link — the 0.1.x folder ${claudeLinkOf(name)}/ is not moved through it, and Claude Code keeps reading that old copy; make ${parent} a real folder (or move ${claudeLinkOf(name)}/ to ${skillFolderOf(name)}/ by hand) and run npx agboss skills sync`,
});

/** The text of the move's warning: what moved, what to commit, what to fix in `.gitignore`. */
const movedText = (name: string): string =>
  `${claudeLinkOf(name)}/ moved to ${skillFolderOf(name)}/ (one copy for every coding agent): commit ${skillFolderOf(name)}/; ${claudeLinkOf(name)} is now a local link to it — in .gitignore replace the old "${claudeLinkOf(name)}/" line with "${claudeLinkOf(name)}" (no trailing slash)`;

/** The plan of the old folder against its manifest, and what the new one keeps from it. */
export interface LegacyPlan {
  readonly plan: SyncPlan;
  readonly kept: readonly KeptFile[];
  /** What is said about the old folder's own links. */
  readonly warnings: readonly SkillsWarning[];
}

/**
 * The old folder's plan, its unmanaged files and its own links that stay inside the project (the
 * extra-(a) rule of the new folder), as files to carry over; every link is named (#1077).
 */
export function legacyPlanOf(
  root: string,
  name: string,
  legacy: Extract<Legacy, { kind: "managed" }>,
  files: readonly SkillFile[],
  source: PlanSource,
): LegacyPlan {
  const plan = planSync(legacy.folder, legacy.manifest, files, source);
  const links = ownLinksOf(
    root,
    name,
    files.map((file) => file.path),
    claudeLinkOf(name),
  );
  return {
    plan,
    kept: [
      ...plan.unmanaged.map((path) => ({ from: join(legacy.folder, path), path })),
      ...links.kept,
    ],
    warnings: links.warnings,
  };
}

/** Removes the old folder and says it moved; a removal that fails leaves it for the next run. */
export function removeLegacy(folder: string, name: string, ops: ReplaceOps): SkillsWarning[] {
  try {
    ops.rm(folder);
    return [{ code: SkillsWarningCode.Moved, message: movedText(name) }];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [
      {
        code: SkillsWarningCode.SyncFailed,
        message: `${claudeLinkOf(name)}/ not removed: ${reason} — the next agboss skills sync finishes the move`,
      },
    ];
  }
}

/**
 * Refuses (throws) when a file would be written below a link in `target`: a crafted or
 * half-migrated layout must not make the move write outside the project (#983 D2). Nothing is
 * written before every path is checked.
 */
export function assertCarryable(target: string, name: string, kept: readonly KeptFile[]): void {
  for (const file of kept) {
    const parent = dirname(file.path);
    const linked = parent === "." ? undefined : linkedBelow(target, parent);
    if (linked !== undefined) throw new LinkedPathError(`${skillFolderOf(name)}/${linked}`);
  }
}

/** True when `a` and `b` are regular files of the same bytes, or links of the same text. */
const sameFile = (a: string, b: string): boolean => {
  const first = lstatSync(a, { throwIfNoEntry: false });
  const second = lstatSync(b, { throwIfNoEntry: false });
  if (first?.isSymbolicLink() === true && second?.isSymbolicLink() === true)
    return readlinkSync(a) === readlinkSync(b);
  return (
    first?.isFile() === true && second?.isFile() === true && readFileSync(a).equals(readFileSync(b))
  );
};

/** Makes `to` from the old folder's `file`: its bytes, or — an own link — its text, never followed. */
function copyEntry(file: KeptFile, to: string): void {
  if (file.isLink === true) symlinkSync(readlinkSync(file.from), to);
  else copyFileSync(file.from, to);
}

/**
 * Saves the old folder's `file` as `<name>.legacy` beside the copy's `to`, which holds something
 * else (`.legacy.2` … when that name is another content's): the copy's entry stays, nothing is lost.
 */
function saveLegacy(file: KeptFile, name: string, to: string, isFile: boolean): SkillsWarning {
  let copy = `${to}.legacy`;
  for (let n = 2; lstatSync(copy, { throwIfNoEntry: false }) !== undefined; n += 1) {
    if (sameFile(file.from, copy)) break;
    copy = `${to}.legacy.${String(n)}`;
  }
  if (lstatSync(copy, { throwIfNoEntry: false }) === undefined) copyEntry(file, copy);
  const what = isFile
    ? `differs from ${claudeLinkOf(name)}/${file.path} — kept the ${skillFolderOf(name)} one`
    : `is a link or a folder where ${claudeLinkOf(name)}/${file.path} has an own entry — kept as it is`;
  return {
    code: SkillsWarningCode.UnmanagedFile,
    message: `${skillFolderOf(name)}/${file.path} ${what}; the old content is saved as ${skillFolderOf(name)}/${copy.slice(to.length - file.path.length)}`,
  };
}

/**
 * Copies the old folder's own files and links the new one lacks (an interrupted move finishing).
 * An entry in both with other content keeps the new folder's and saves the old one as
 * `<name>.legacy` — also when the new folder has a link or a folder there. If a save fails, this
 * throws and the old folder stays for the next run.
 */
export function carryOver(
  root: string,
  name: string,
  target: string,
  kept: readonly KeptFile[],
): SkillsWarning[] {
  assertCarryable(target, name, kept);
  const warnings: SkillsWarning[] = [];
  for (const file of kept) {
    const to = join(target, file.path);
    if (file.isLink === true && !staysInside(root, file.from, to)) {
      warnings.push({
        code: SkillsWarningCode.UnmanagedFile,
        message: `${skillFolderOf(name)}/${file.path} is a link that leaves the project from its new place — not created; put project rules in AGENTS.md`,
      });
      continue;
    }
    // lstat: a dangling link at `to` is "there" — copying would write through it
    const there = lstatSync(to, { throwIfNoEntry: false });
    if (there !== undefined) {
      if (!sameFile(file.from, to)) warnings.push(saveLegacy(file, name, to, there.isFile()));
      continue;
    }
    mkdirSync(dirname(to), { recursive: true });
    copyEntry(file, to);
  }
  return warnings;
}
