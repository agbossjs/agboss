import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { projectCoverage } from "../cli/gate-tests.js";
import { ScaffoldUsageError } from "./errors.js";
import { draftTestFile } from "./test-drafts.js";
import { siblingTestOf, type ComponentCoverage } from "../analysis/test-coverage.js";
import { placeTests } from "./test-location.js";
import type { Changes, FileToWrite } from "./write.js";

/**
 * `agboss generate test [<src-file>… | --missing]` (#998): draft tests for the components that have
 * none. A draft is a file of `todo`s; the test-presence check of the project gate (#997) reports it as
 * `[test.incomplete]` until a test asserts something. Never over a file that exists: a component whose
 * draft is already written is left as it is, and said.
 */

/** What the plan is and what it left out. */
export interface TestPlan {
  readonly changes: Changes;
  readonly notes: readonly string[];
}

const posixOf = (path: string): string => path.split("\\").join("/");

/** The drafts for the given source files, or for every component that has no test. */
export function planTests(
  root: string,
  applicationFile: string,
  files: readonly string[],
  missing: boolean,
): TestPlan {
  if (missing === files.length > 0)
    throw new ScaffoldUsageError(
      missing
        ? "generate test takes <src-file>… or --missing, not both"
        : "generate test takes <src-file>… or --missing",
    );
  const asked = files.map((file) => posixOf(posix.normalize(posixOf(file))));
  const coverage = projectCoverage(applicationFile);
  const unknown = asked.filter((file) => !coverage.some((one) => one.file === file));
  if (unknown.length > 0)
    throw new ScaffoldUsageError(
      `no component the application reaches in: ${unknown.join(", ")} (a path relative to the project's root)`,
    );
  const wanted = coverage.filter(
    (one) =>
      one.status !== "exempt" &&
      one.status !== "covered" &&
      (missing
        ? one.status === "missing" || one.status === "needs-test-agent"
        : asked.includes(one.file)),
  );
  const byFile = new Map<string, ComponentCoverage[]>();
  for (const one of wanted) byFile.set(one.file, [...(byFile.get(one.file) ?? []), one]);
  const notes: string[] = [];
  const create: FileToWrite[] = [];
  for (const [file, components] of byFile) {
    const [draft] = placeTests(root, [
      draftTestFile(
        siblingTestOf(file),
        file,
        components.map((one) => ({ className: one.className, decorator: one.decorator })),
      ),
    ]);
    if (draft === undefined) continue;
    if (existsSync(join(root, draft.path))) notes.push(`left out: ${draft.path} exists`);
    else create.push(draft);
  }
  return { changes: { create, modify: [] }, notes };
}
