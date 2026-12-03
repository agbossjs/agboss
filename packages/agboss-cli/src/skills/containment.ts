import { lstatSync } from "node:fs";
import { join, sep } from "node:path";
import type { LinkOps } from "./link.js";
import { skillFolderOf, SkillsWarningCode, type SkillsWarning } from "./status.js";

/**
 * The guard of every write the skills sync makes (#983): the folders it writes in or removes from
 * must really be inside the project. `lstat` of a last path component does not see a symlinked
 * parent — a cloned repository may ship `.claude -> ~` or `.agents -> /somewhere`, and a move, a
 * swap, a link or a leftover cleanup would then act outside the project. A link that stays inside
 * the project is fine; one that leaves it is refused with a warning and nothing is touched.
 */

/** The folders a sync writes in or reads from, below the root, and each skill's own; the ones that exist are checked. */
const GUARDED = [".claude", ".claude/skills", ".agents", ".agents/skills"];

/** A path as it is compared: on Windows case and separators do not matter. */
const comparable = (path: string, platform: NodeJS.Platform): string => {
  const bare = path.startsWith("\\\\?\\") ? path.slice(4) : path;
  return platform === "win32" ? bare.replaceAll("/", "\\").toLowerCase() : bare;
};

/** The first guarded folder (relative to `root`) whose real place is outside the project, if any. */
export function outsideProject(
  root: string,
  ops: Pick<LinkOps, "realpath" | "lstat" | "platform">,
  skills: readonly string[] = [],
): string | undefined {
  const { platform } = ops;
  const base = comparable(ops.realpath(root) ?? root, platform);
  for (const relative of [...GUARDED, ...skills.map(skillFolderOf)]) {
    const real = ops.realpath(join(root, relative));
    // a dangling link would let `mkdir -p` create its target, wherever that is
    if (real === undefined) {
      if (ops.lstat(join(root, relative))?.isSymbolicLink() === true) return relative;
      continue;
    }
    if (isElsewhere(comparable(real, platform), base, platform)) return relative;
  }
  return undefined;
}

/** True when the real place `at` is neither the project's root `base` nor below it. */
function isElsewhere(at: string, base: string, platform: NodeJS.Platform): boolean {
  const below = base.endsWith(sep) ? base : base + (platform === "win32" ? "\\" : sep);
  return at !== base && !at.startsWith(below);
}

/** The warning for a folder that leaves the project. */
export const outsideWarning = (relative: string): SkillsWarning => ({
  code: SkillsWarningCode.OutsideProject,
  message: `${relative} is a link that leaves the project — skills not synced and nothing touched; remove the link (or point it inside the project) and run npx agboss skills sync`,
});

/** A write that would go through a link inside a managed folder: refused, nothing written. */
export class LinkedPathError extends Error {
  constructor(readonly relative: string) {
    super(`${relative} is a link inside the skills folder`);
  }
}

/**
 * The first component of `path` below `base` that is a symlink (`lstat`, so a link is not
 * followed; "/"-separated), or undefined. `realpath` of the parents alone would pass a link to a
 * folder that stays inside the project, and a write through it still lands where nobody looks.
 */
export function linkedBelow(base: string, path: string): string | undefined {
  let at = base;
  const seen: string[] = [];
  for (const part of path.split("/")) {
    at = join(at, part);
    seen.push(part);
    const found = lstatSync(at, { throwIfNoEntry: false });
    if (found === undefined) return undefined;
    if (found.isSymbolicLink()) return seen.join("/");
  }
  return undefined;
}

/** The warning for a write refused because a folder inside the skills folder is a link. */
export const linkedWarning = (relative: string): SkillsWarning => ({
  code: SkillsWarningCode.OutsideProject,
  message: `${relative} is a link inside the skills folder — skills not synced and nothing touched; remove the link and run npx agboss skills sync`,
});
