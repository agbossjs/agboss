import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { CliError } from "../cli/errors.js";

/**
 * Symlink-safe filesystem helpers for refactor commands (#1625): every path segment from `root` down is checked with
 * `lstatSync` so a symbolic link (leaf or ancestor, in-repo or outside) is never followed or rewritten.
 */

const toPosix = (path: string): string => path.split("\\").join("/");

const refuseLink = (shown: string): never => {
  throw new CliError(
    "usage",
    "refactor.path-outside",
    `refusing to follow or rewrite symbolic link ${shown}: nothing was written`,
  );
};

/** Throws `refactor.path-outside` if any segment from `root` down to `absPath` exists and is a symbolic link. */
export function refuseSymlink(root: string, absPath: string): void {
  const rel = toPosix(relative(root, absPath));
  if (rel === "" || rel === "." || rel.startsWith("../") || rel === "..") return;
  let current = root;
  const parts = rel.split("/").filter((part) => part !== "" && part !== ".");
  let built = "";
  for (const part of parts) {
    current = join(current, part);
    built = built === "" ? part : `${built}/${part}`;
    try {
      if (lstatSync(current).isSymbolicLink()) refuseLink(built);
    } catch (error) {
      if (error instanceof CliError) throw error;
      return;
    }
  }
}

/** Walks `join(root, relDir)` returning project-relative POSIX file paths; refuses any symbolic link encountered. */
export function safeWalk(
  root: string,
  relDir: string,
  skip: ReadonlySet<string> = new Set(),
): string[] {
  const absDir = join(root, relDir);
  refuseSymlink(root, absDir);
  if (!existsSync(absDir)) return [];
  return readdirSync(absDir).flatMap((name) => {
    if (skip.has(name)) return [];
    const rel =
      relDir === "." ||
      // Stryker disable next-line ConditionalExpression: posix.join("", name) === name
      relDir === ""
        ? name
        : posix.join(relDir, name);
    const abs = join(root, rel);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) refuseLink(rel);
    return stat.isDirectory() ? safeWalk(root, rel, skip) : [rel];
  });
}

const CASSETTE_DIRS = ["src", "tests", "eval-suites", "eval", "cassettes"] as const;
const CASSETTE_SUFFIX = ".cassette.json";

function walkCassettes(root: string, relDir: string, found: string[]): void {
  const absDir = join(root, relDir);
  refuseSymlink(root, absDir);
  if (!existsSync(absDir)) return;
  for (const name of readdirSync(absDir)) {
    if (name === "node_modules") continue;
    const rel = posix.join(relDir, name);
    const stat = lstatSync(join(root, rel));
    if (stat.isSymbolicLink()) {
      if (name.endsWith(CASSETTE_SUFFIX)) refuseLink(rel);
      continue;
    }
    if (stat.isDirectory()) walkCassettes(root, rel, found);
    else if (name.endsWith(CASSETTE_SUFFIX)) found.push(rel);
  }
}

/** Every `.cassette.json` at root or under cassette folders; refuses symlinked cassettes, ignores unrelated symlinks. */
export function safeCassetteFiles(root: string): readonly string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith(CASSETTE_SUFFIX)) continue;
    if (lstatSync(join(root, name)).isSymbolicLink()) refuseLink(name);
    else found.push(name);
  }
  for (const dir of CASSETTE_DIRS) walkCassettes(root, dir, found);
  return found.sort();
}
