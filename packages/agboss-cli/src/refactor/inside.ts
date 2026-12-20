import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import nodePath, { basename, dirname, join, resolve } from "node:path";

/**
 * Where a path really is (#1625): symlinks resolved, and for a path that does not exist yet the real path of its nearest
 * folder that does. What a tool call (`mcp-cli`) and a refactor's workspace are confined to is decided on this, never on
 * the text of a path.
 */

/** The path functions confinement reads: `node:path` itself, `path.posix` or `path.win32`. */
export type PathRules = Pick<typeof nodePath.posix, "relative" | "isAbsolute">;

/**
 * Whether `target` is `root` or lies under it, both already real paths, by the rules of `paths`. A relative path that
 * is absolute is another drive or a UNC share (win32); one whose first segment is `..` climbs out; `..x` is a name.
 */
export function isUnder(paths: PathRules, root: string, target: string): boolean {
  const from = paths.relative(root, target);
  return !paths.isAbsolute(from) && from.split(/[\\/]/u)[0] !== "..";
}

/**
 * The real path of `path`. One that does not exist yet is its parent's real path with its own name after it. A
 * dangling symlink is where its target is (a write through it lands there), resolved the same way; a loop of links
 * throws (`ELOOP`).
 */
export function realOf(path: string): string {
  const full = resolve(path);
  if (lstatSync(full, { throwIfNoEntry: false }) === undefined)
    return join(realOf(dirname(full)), basename(full));
  try {
    return realpathSync(full);
  } catch (error) {
    // an entry that is there and whose real path is missing is a dangling link: judged by its target
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return realOf(resolve(realpathSync(dirname(full)), readlinkSync(full)));
}

/**
 * Whether `path` is `root` or lies under it, both read by where they really are. A dangling symlink to a place inside
 * is inside (a write through it stays inside); one to a place outside is not; a loop of links is not.
 */
export function isInside(root: string, path: string): boolean {
  try {
    return isUnder(nodePath, realOf(root), realOf(path));
  } catch {
    // a path that cannot be resolved (a loop of links) is not shown to be inside: refused
    return false;
  }
}
