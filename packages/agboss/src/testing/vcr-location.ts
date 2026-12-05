import path from "node:path";
import { expect } from "vitest";

/** Where a test's cassettes go unless its `vcr.dir` says: `__snapshots__` next to the test file. */
export function defaultCassetteDir(): string {
  const { testPath } = expect.getState();
  return path.join(
    testPath === undefined ? process.cwd() : path.dirname(testPath),
    "__snapshots__",
  );
}
