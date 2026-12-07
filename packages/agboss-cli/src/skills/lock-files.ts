import { randomBytes } from "node:crypto";
import {
  closeSync,
  futimesSync,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";

/** What a waiter leaves in a lock folder it cannot judge by time: its mtime is when it first saw the lock as it is. */
export const SEEN_MARKER = "seen-future";

/**
 * Whole-millisecond mtime, rounded (matching `Date.now()` and the `new Date(wholeMsOf(ms))` writers).
 * `Stats.mtimeMs` carries sub-millisecond fractions — and on Node 22 `futimesSync` with `new Date(ms)`
 * truncates ~half of timestamps to `ms - 0.001` — which would otherwise shift whole-ms age and skew bounds.
 */
export function wholeMsOf(mtimeMs: number): number {
  return Math.round(mtimeMs);
}

/** Whole-millisecond mtime of `path` (`lstat`, never following a link). */
export function mtimeOf(path: string): number {
  return wholeMsOf(lstatSync(path).mtimeMs);
}

/** Whole-millisecond mtime of `path`, or `undefined` when it cannot be stat'ed. */
export function tryMtimeOf(path: string): number | undefined {
  let mtime: number | undefined;
  try {
    mtime = mtimeOf(path);
  } catch {
    // missing or unreadable entry: no mtime
  }
  return mtime;
}

/** Signed whole-millisecond age of `mtimeMs` at `now` (negative when `mtimeMs` lies ahead of `now`). */
export function mtimeAgeOf(mtimeMs: number, now: number): number {
  return now - wholeMsOf(mtimeMs);
}

/**
 * How long ago `path` was last written, signed (negative: the time lies ahead); undefined when it
 * cannot be stat'ed. What to make of a time far ahead is the caller's (`readHolder`, `observed`).
 */
export function ageOf(path: string, now: number = Date.now()): number | undefined {
  const mtime = tryMtimeOf(path);
  return mtime === undefined ? undefined : now - mtime;
}

/**
 * Everything written, touched or read in the lock folder goes through `lstat`: a cloned project can
 * ship the folder with an entry that is a link to a file outside it (`~/.bashrc`), and a write
 * through it would change that file. A non-regular entry is never followed; it is removed itself.
 */
export const isRegular = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** Removes the entry itself (a link is not followed, a folder is not entered); false when it stays. */
export function unlinkEntry(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
  }
}

/**
 * Writes `text` to `path` as a new file made `wx` beside it and renamed over it: what is at `path`
 * (a link to somewhere else included) is replaced, never written through. `at` is the file's
 * mtime (this clock's now), set on the new file before it is renamed into place.
 */
export function writeBeside(path: string, text: string, at: number = Date.now()): void {
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(temp, "wx");
    try {
      writeSync(fd, text);
      const stamp = new Date(wholeMsOf(at));
      futimesSync(fd, stamp, stamp);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
