import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { LOCK_NAME } from "./lock.js";
import { mtimeAgeOf, mtimeOf } from "./lock-files.js";
import { SKEW_MS } from "./lock-owner.js";
import { MANIFEST_FILE, readManifest } from "./manifest.js";
import { renameRetrying, REAL_REPLACE_OPS, type ReplaceOps } from "./replace.js";
import { filesUnder, type SkillFile } from "./source.js";
import {
  CLAUDE_SKILLS_ROOT,
  claudeLinkOf,
  skillFolderOf,
  SkillsWarningCode,
  SKILLS_ROOT,
  TEMP_PREFIX,
} from "./status.js";
import type { SkillsWarning } from "./status.js";

/**
 * What a crashed swap leaves (#983 D1, #999): `.agents/.agboss-skills-<skill>-<random>` (the new
 * folder) and `-old` (the previous one), in `.agents/` and in `.claude/skills/`. A crash
 * between the swap's two renames leaves no `.agents/skills/<skill>` at all and the project's own
 * files only here: the next sync restores the newest complete leftover of that skill first, and a
 * leftover is deleted only when nothing of the project's is lost with it.
 */

/** A temporary folder untouched this long belongs to a crashed run, not to one writing right now. */
export const LEFTOVER_AGE_MS = 5 * 60 * 1000;

const isLeftover = (name: string): boolean =>
  name.startsWith(TEMP_PREFIX) && !name.startsWith(LOCK_NAME);

const escaped = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The skill a leftover belongs to (`.agboss-skills-<skill>-<8 hex>[-old]`); none for a name of no skill of the bundle. */
function leftoverOwner(name: string, skills: readonly string[]): string | undefined {
  const rest = name.slice(TEMP_PREFIX.length);
  return [...skills]
    .sort((a, b) => b.length - a.length)
    .find((skill) => new RegExp(`^${escaped(skill)}-[0-9a-f]{8}(-old)?$`).test(rest));
}

/** The leftovers of `folder` (absolute paths), newest first; the name breaks a tie. */
function leftoversIn(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter(isLeftover)
    .map((name) => join(folder, name))
    .filter((path) => lstatSync(path).isDirectory())
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs || (a < b ? 1 : -1));
}

/** True when nothing of anyone's is at `target`: missing, or an empty folder. */
function isEmptyPlace(target: string): boolean {
  const found = lstatSync(target, { throwIfNoEntry: false });
  if (found === undefined) return true;
  return found.isDirectory() && readdirSync(target).length === 0;
}

/**
 * Puts the newest complete leftover of the skill `name` (one with a manifest) back at
 * `.agents/skills/<name>` when that folder is gone, so the plan that follows sees the project's own
 * files. A folder that exists and has a manifest, or has files of the user's, is never replaced.
 */
export function restoreLeftover(
  root: string,
  name: string,
  skills: readonly string[],
  ops: ReplaceOps,
): void {
  const target = join(root, skillFolderOf(name));
  if (readManifest(target) !== undefined || !isEmptyPlace(target)) return;
  const found = leftoversIn(join(root, ".agents"))
    .filter((path) => leftoverOwner(basename(path), skills) === name)
    .find((path) => readManifest(path) !== undefined);
  if (found === undefined) return;
  if (existsSync(target)) ops.rm(target);
  renameRetrying(found, target, ops);
}

const sameBytes = (a: string, b: string): boolean =>
  existsSync(a) && existsSync(b) && readFileSync(a).equals(readFileSync(b));

/** The files of a leftover that are the project's own and exist nowhere else: deleting it loses them. */
function lostWith(
  leftover: string,
  lives: readonly string[],
  files: readonly SkillFile[],
): string[] {
  const known = new Set([
    ...Object.keys(readManifest(leftover)?.files ?? {}),
    ...lives.flatMap((live) => Object.keys(readManifest(live)?.files ?? {})),
    ...files.map((file) => file.path),
  ]);
  return filesUnder(leftover)
    .filter((path) => path !== MANIFEST_FILE && !known.has(path))
    .filter((path) => !lives.some((live) => sameBytes(join(leftover, path), join(live, path))));
}

/** One skill of the bundle with its files, as the leftovers are judged against. */
export interface BundleSkill {
  readonly name: string;
  readonly files: readonly SkillFile[];
}

/**
 * True when nothing is writing to the leftover now: untouched for minutes, or dated further ahead
 * than a clock skew (#1258) — a holder killed with its clock set forward, whose folder would
 * otherwise wait for the wall clock to catch up. The sync holds the project's lock here, so no
 * other check is mid-write.
 */
export function isLeftoverIdle(mtimeMs: number, now: number): boolean {
  const ageMs = mtimeAgeOf(mtimeMs, now);
  return ageMs > LEFTOVER_AGE_MS || ageMs < -SKEW_MS;
}

/**
 * Removes the leftovers that are idle (see `isLeftoverIdle`) — except one that holds files of the project's
 * own which the live folder lacks: kept, with a warning naming it. A leftover is judged against the
 * skill it belongs to; one that belongs to none of the bundle's is judged against all of them.
 */
export function removeLeftovers(
  root: string,
  bundle: readonly BundleSkill[],
  ops: ReplaceOps = REAL_REPLACE_OPS,
): SkillsWarning[] {
  const names = bundle.map((skill) => skill.name);
  const warnings: SkillsWarning[] = [];
  for (const folder of [join(root, ".agents"), join(root, CLAUDE_SKILLS_ROOT)]) {
    for (const path of leftoversIn(folder)) {
      if (!isLeftoverIdle(mtimeOf(path), Date.now())) continue;
      const owner = leftoverOwner(basename(path), names);
      const owned = bundle.filter((skill) => owner === undefined || skill.name === owner);
      const lives = owned.flatMap((skill) => [
        join(root, skillFolderOf(skill.name)),
        join(root, claudeLinkOf(skill.name)),
      ]);
      const lost = lostWith(
        path,
        lives,
        owned.flatMap((skill) => skill.files),
      );
      if (lost.length === 0) ops.rm(path);
      else
        warnings.push({
          code: SkillsWarningCode.UnmanagedFile,
          message: `${relative(root, path)} holds your own files (${lost.join(", ")}) that ${owner === undefined ? SKILLS_ROOT : skillFolderOf(owner)} lacks — kept; copy them back or remove the folder`,
        });
    }
  }
  return warnings;
}
