import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

/** The files of a project folder, read for `generate openapi --sync` (#1625). */

const SKIPPED: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  "dist",
  ".agboss",
  ".scaffold-tmp",
]);

export const filesUnder = (root: string, dir: string): string[] =>
  !existsSync(join(root, dir))
    ? []
    : readdirSync(join(root, dir)).flatMap((name) => {
        const path = posix.join(dir, name);
        if (SKIPPED.has(name)) return [];
        return statSync(join(root, path)).isDirectory() ? filesUnder(root, path) : [path];
      });

export const textOf = (root: string, path: string): string =>
  readFileSync(join(root, path), "utf8");
