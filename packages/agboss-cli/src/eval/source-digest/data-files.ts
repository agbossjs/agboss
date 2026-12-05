import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { problemOf, type DataRun } from "./types.js";

/**
 * The data files a digest reads (cassettes, prompts, fixtures, attachments): read as bytes and never loaded. A symbolic link, or
 * a file whose real path is outside the project, is refused — the tree under review is the pull request's, and a link in it can
 * point anywhere.
 */

export type DataFile =
  | { readonly kind: "absent" }
  | { readonly kind: "unsafe"; readonly reason: string }
  | { readonly kind: "file"; readonly bytes: Buffer };

const isWithin = (dir: string, path: string): boolean => {
  const rel = relative(dir, path);
  return !rel.startsWith("..") && !isAbsolute(rel);
};

/** Whether a failed read says the file is not there: the error of a file system call carries its code. */
const isAbsent = (error: unknown): boolean =>
  (error as { readonly code?: unknown }).code === "ENOENT";

/** The file at the absolute path `path`, read as data; a path outside the project is refused whether or not anything is there. */
export function dataFileOf(run: DataRun, path: string): DataFile {
  const { realRoot } = run;
  if (!isWithin(run.project.root, path) && !isWithin(realRoot, path))
    return { kind: "unsafe", reason: "is outside the project" };
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { kind: "unsafe", reason: "is a symbolic link" };
    if (!stat.isFile()) return { kind: "unsafe", reason: "is not a regular file" };
    if (!isWithin(realRoot, realpathSync(path)))
      return { kind: "unsafe", reason: "is outside the project" };
    return { kind: "file", bytes: readFileSync(path) };
  } catch (error) {
    return isAbsent(error) ? { kind: "absent" } : { kind: "unsafe", reason: "cannot be read" };
  }
}

/** The digest line of a file a digest names: `<label>:<sha256>`, `<label>:absent` for one that is not there yet; an unsafe one is a problem. */
export function fileLine(run: DataRun, file: string, label: string, path: string): string {
  const found = dataFileOf(run, path);
  if (found.kind === "unsafe") {
    problemOf(run, file, `${label} ${found.reason}: it is not read, so it cannot be digested`);
    return `${label}:unsafe`;
  }
  return `${label}:${found.kind === "absent" ? "absent" : createHash("sha256").update(found.bytes).digest("hex")}`;
}
