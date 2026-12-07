/** #1013 (acceptance): a lock is made complete beside its place and renamed in, never made in place. */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  utimesSync,
  type PathLike,
  type TimeLike,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";

/** What the mocked fs saw: folders made, renames into the lock, and mtime values passed to *utimesSync. */
const seen = vi.hoisted(
  (): {
    made: string[];
    atRename: { to: string; held: string[] }[];
    stamps: TimeLike[];
  } => ({
    made: [],
    atRename: [],
    stamps: [],
  }),
);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    mkdirSync: ((path: string, options?: never): void => {
      seen.made.push(basename(path));
      actual.mkdirSync(path, options);
    }) as typeof actual.mkdirSync,
    renameSync: (from: string, to: string) => {
      const held = actual.lstatSync(from).isDirectory() ? actual.readdirSync(from) : [];
      seen.atRename.push({ to: basename(to), held });
      actual.renameSync(from, to);
    },
    futimesSync: (fd: number, atime: TimeLike, mtime: TimeLike): void => {
      seen.stamps.push(atime, mtime);
      actual.futimesSync(fd, atime, mtime);
    },
    lutimesSync: (path: PathLike, atime: TimeLike, mtime: TimeLike): void => {
      seen.stamps.push(atime, mtime);
      actual.lutimesSync(path, atime, mtime);
    },
  };
});

const { LOCK_NAME, withSyncLock } = await import("../../src/skills/lock.js");
const { mtimeOf, writeBeside } = await import("../../src/skills/lock-files.js");
const { OWNER_PREFIX } = await import("../../src/skills/lock-owner.js");

describe("#1013 AC1: the lock is created atomically", () => {
  it("AC1: the lock folder is never made in place; at its rename it already holds its owner file", () => {
    const root = mkdtempSync(join(tmpdir(), "agboss-atomic-"));

    withSyncLock(root, () => 1);

    expect(seen.made).not.toContain(LOCK_NAME);
    const into = seen.atRename.filter((move) => move.to === LOCK_NAME);
    expect(into).toHaveLength(1);
    expect(into[0]?.held).toHaveLength(1);
    expect(into[0]?.held[0]?.startsWith(OWNER_PREFIX)).toBe(true);
    expect(readdirSync(join(root, ".agents"))).toEqual([]);
  });

  it("lock writers stamp Date objects at whole milliseconds, never numeric seconds", () => {
    seen.stamps.length = 0;
    const root = mkdtempSync(join(tmpdir(), "agboss-stamp-"));
    const agents = join(root, ".agents");
    mkdirSync(agents, { recursive: true });
    const crashed = join(agents, `${LOCK_NAME}-new-aaaa1111`);
    mkdirSync(crashed);
    const future = new Date(Date.now() + 3_600_000);
    utimesSync(crashed, future, future);

    const file = join(root, "marker");
    writeBeside(file, "seen", 1_796_582_137_672 + 0.4);
    expect(mtimeOf(file)).toBe(1_796_582_137_672);

    withSyncLock(root, (renew) => {
      renew();
      return 1;
    });

    expect(seen.stamps.length).toBeGreaterThanOrEqual(6);
    for (const stamp of seen.stamps) {
      expect(stamp).toBeInstanceOf(Date);
      expect(Number.isInteger(stamp instanceof Date ? stamp.getTime() : NaN)).toBe(true);
    }
  });
});
