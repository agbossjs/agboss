import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/**
 * Where a path really is (#1625): symlinks resolved, and for a path that does not exist yet the real path of its nearest
 * folder that does. What a tool call (`mcp-cli`) and a refactor's workspace are confined to is decided on this, never on
 * the text of a path.
 */

/** The real path of `path`; when it does not exist yet, of its parent with its own name after it. */
export function realOf(path: string): string {
  const full = resolve(path);
  return existsSync(full) ? realpathSync(full) : join(realOf(dirname(full)), basename(full));
}

/** Whether `path` is `root` or lies under it, both read by where they really are. */
export function isInside(root: string, path: string): boolean {
  const from = relative(realOf(root), realOf(path));
  return from !== ".." && !from.startsWith(`..${sep}`);
}
