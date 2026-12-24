import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { CliError } from "../cli/errors.js";

/**
 * Symlink-safe filesystem helpers for refactor commands (#1625): a symbolic link among the files to read or write is
 * never followed out of the project and never rewritten or destroyed — refuse it before the first write, naming it.
 */

const toPosix = (path: string): string => path.split("\\").join("/");

/** Throws `refactor.path-outside` if `absPath` exists and is a symbolic link. */
export function refuseSymlink(root: string, absPath: string): void {
  if (!existsSync(absPath)) {
    // dangling symlink: existsSync is false while lstatSync succeeds
    try {
      if (!lstatSync(absPath).isSymbolicLink()) return;
    } catch {
      return;
    }
  } else if (!lstatSync(absPath).isSymbolicLink()) {
    return;
  }
  const shown = toPosix(relative(root, absPath));
  throw new CliError(
    "usage",
    "refactor.path-outside",
    `refusing to follow or rewrite symbolic link ${shown}: nothing was written`,
  );
}

/** Walks `join(root, relDir)` returning project-relative POSIX file paths; refuses any symbolic link encountered. */
export function safeWalk(
  root: string,
  relDir: string,
  skip: ReadonlySet<string> = new Set(),
): string[] {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) {
    refuseSymlink(root, absDir);
    return [];
  }
  refuseSymlink(root, absDir);
  return readdirSync(absDir).flatMap((name) => {
    if (skip.has(name)) return [];
    const rel = posix.join(relDir, name);
    const abs = join(root, rel);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink())
      throw new CliError(
        "usage",
        "refactor.path-outside",
        `refusing to follow or rewrite symbolic link ${rel}: nothing was written`,
      );
    return stat.isDirectory() ? safeWalk(root, rel, skip) : [rel];
  });
}
