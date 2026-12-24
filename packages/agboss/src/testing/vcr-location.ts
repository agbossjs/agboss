import path from "node:path";
import { vitest } from "./optional-vitest.js";

/** Where a test's cassettes go unless its `vcr.dir` says: `__snapshots__` next to the test file, or in the working directory outside a test. */
export function defaultCassetteDir(): string {
  const testPath = vitest?.expect.getState().testPath;
  return path.join(
    testPath === undefined ? process.cwd() : path.dirname(testPath),
    "__snapshots__",
  );
}
