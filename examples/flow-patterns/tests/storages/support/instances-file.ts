import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll } from "vitest";

/**
 * Linux's RAM-backed folder, when there is one: every commit on a SQLite file in WAL mode is an
 * fsync, which blocks the test's event loop until the disk answers. On a CI runner whose disk is
 * throttled, that took about 80 ms a commit — some 200 commits of one test were 16 s, "Test timed out
 * in 5000ms" (#1698). The file locks and the WAL's shared memory work there as on a disk; the tests
 * are about two instances on one file, not about the disk. Elsewhere (macOS) the system's temporary
 * folder.
 */
function instancesRoot(): string {
  try {
    return statSync("/dev/shm").isDirectory() ? "/dev/shm" : tmpdir();
  } catch {
    return tmpdir();
  }
}

/**
 * A SQLite file of its own (`AGBOSS_SQLITE_PATH`, what the application's storage reads in place
 * of `:memory:`) for each test of the calling `describe`, for `testWith(App, { instances: 2 })`
 * (#550): the instances of one test share it, no other test sees it. A test's ids start again at
 * `thread-1` / `execution-1` (`SequentialIdGenerator`), so a file shared with another test would hold
 * other trees under the same ids: their threads, records, leases and fenced effects.
 *
 * Call it inside the `describe` of the instances' tests, never at a file's top level: there its
 * `beforeEach` would put every test of the file on a file, the single-instance ones too, which the
 * config keeps in memory (#1698).
 */
export function instancesFilePerTest(): void {
  const folder = mkdtempSync(join(instancesRoot(), "flow-patterns-instances-"));
  let count = 0;
  const nextFile = (): void => {
    count += 1;
    process.env.AGBOSS_SQLITE_PATH = join(folder, `test-${String(count)}.sqlite`);
  };
  // the test's application is built by an automatic fixture, before a nested `beforeEach` runs:
  // the first test's file is named before the tests, each next one after the test before it
  beforeAll(nextFile);
  afterEach(nextFile);
  afterAll(() => {
    process.env.AGBOSS_SQLITE_PATH = ":memory:";
    rmSync(folder, { recursive: true, force: true });
  });
}
