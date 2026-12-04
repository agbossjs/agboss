import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openSourceProject, type SourceProject } from "../../src/analysis/source-project.js";

/** A project of the given files (path → text) in a temporary folder, opened with no `tsconfig`. */
export function projectOf(files: Readonly<Record<string, string>>): SourceProject {
  const root = mkdtempSync(join(tmpdir(), "agboss-997-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return openSourceProject({ root });
}

/** A value a test knows is there, said once: the test fails with the words of what is missing, not with a `TypeError` after it. */
export function defined<T>(value: T | undefined, what = "the value"): T {
  if (value === undefined) throw new Error(`${what} is not there`);
  return value;
}
