import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join, relative, sep } from "node:path";
import type { ReplayStore } from "@agboss/core/internal";
import { trackedCachePathsOf } from "../cli/check-eval-cache.js";
import { CliError } from "../cli/errors.js";

/**
 * The replay cache's folder, `.agboss/eval-cache/` of the project (#863, decisions 26 and 40): flat files, written whole
 * or not at all, read only as what they are. It is a derived artifact of one machine's runs, so it is never trusted by
 * its place: the folder, or a folder above it up to the project, is refused when it is a link (a link committed to a
 * repository would point the cache anywhere); the cache is refused as a whole when git tracks a file of it (a
 * committed entry is another machine's claim); a name that is not exactly `replay-<kind>-<hex>.json` is never opened; a
 * link in a file's place is never followed; a file over the size bound is no entry. Anything it cannot read is no entry:
 * a miss, never an error — an entry is checked by the core before it stands for anything.
 */

const CACHE = [".agboss", "eval-cache"] as const;

/** An entry is a few kilobytes: one over this is no entry. */
export const MAX_ENTRY_BYTES = 4 * 1024 * 1024;

const NAME = /^replay-(?:run|judge|last-run|last-judge)-[0-9a-f]{32}\.json$/u;

const refusal = (code: string, kind: "usage" | "gate", message: string): CliError =>
  new CliError(kind, code, message, {
    hint: "the replay cache is derived data: delete the folder or the link, and ignore .agboss/ in git",
  });

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/** The cache folder of the project at `root`, checked: no link in it or above it, a real path inside the project. */
export function checkedCacheDirOf(root: string): string {
  const dir = join(root, ...CACHE);
  for (const part of [join(root, CACHE[0]), dir])
    if (isLink(part))
      throw refusal(
        "eval.replay-cache-link",
        "usage",
        `refusing to use ${relative(root, part).split(sep).join("/")}: it is a symbolic link; nothing was read or written`,
      );
  if (existsSync(dir)) {
    const real = realpathSync(dir);
    if (!real.startsWith(realpathSync(root) + sep))
      throw refusal(
        "eval.replay-cache-link",
        "usage",
        "refusing to use the replay cache: its real path is outside the project; nothing was read or written",
      );
  }
  const tracked = trackedCachePathsOf(root);
  if (tracked.length > 0)
    throw refusal(
      "eval.cache-tracked-in-git",
      "gate",
      `refusing to use the replay cache: git tracks ${String(tracked.length)} file(s) of .agboss/eval-cache/ (${tracked.slice(0, 3).join(", ")}) — a committed entry is another machine's claim, never replayed`,
    );
  return dir;
}

/** The store over the project's cache folder; the folder is checked here, and again when a file is written. */
export function replayStoreOf(root: string): ReplayStore {
  const dir = checkedCacheDirOf(root);
  return {
    read: (file) => {
      if (!NAME.test(file)) return undefined;
      const path = join(dir, file);
      try {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.size > MAX_ENTRY_BYTES) return undefined;
        return JSON.parse(readFileSync(path, "utf8")) as unknown;
      } catch {
        return undefined;
      }
    },
    write: (file, entry) => {
      if (!NAME.test(file)) throw new Error("not an entry's file name");
      checkedCacheDirOf(root);
      mkdirSync(dir, { recursive: true });
      checkedCacheDirOf(root);
      const path = join(dir, file);
      if (isLink(path)) throw new Error("a link stands in the entry's place");
      const temporary = join(dir, `.${file}.${randomBytes(6).toString("hex")}.tmp`);
      const text = `${JSON.stringify(entry)}\n`;
      let handle: number | undefined;
      try {
        handle = openSync(temporary, "wx", 0o600);
        writeSync(handle, text);
        fsyncSync(handle);
        closeSync(handle);
        handle = undefined;
        renameSync(temporary, path);
      } catch (error) {
        if (handle !== undefined) closeSync(handle);
        try {
          unlinkSync(temporary);
        } catch {
          // nothing of the temporary file is left to remove
        }
        throw error;
      }
    },
  };
}
