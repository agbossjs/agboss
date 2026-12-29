import { CliError } from "../cli/errors.js";
import type { ComponentTarget } from "../targets/component-targets.js";
import { moveCandidates } from "./moves.js";
import { stemOf, suffixOf } from "./names.js";
import type { RefactorProject } from "./project-files.js";
import { referencesOtherFiles } from "./symbol-refs.js";

/** The files `agboss remove` deletes with a component, and when it may not delete them. */

function isDedicatedTest(found: RefactorProject, path: string, target: ComponentTarget): boolean {
  // the application is what a component's own test runs it on, not another component under test
  const other = new Set(
    found.targets
      .filter((one) => one.file !== target.file && one.decorator !== "Application")
      .map((one) => one.file),
  );
  return other.size === 0 || !referencesOtherFiles(found.project, path, other);
}

/** A file that goes with the component may hold no other one: deleting it would take that one with it. */
export function refuseSharedFile(found: RefactorProject, target: ComponentTarget): void {
  const others = found.targets
    .filter((one) => one.file === target.file && one.className !== target.className)
    .map((one) => one.name);
  if (others.length === 0) return;
  throw new CliError(
    "conflict",
    "refactor.shared-file",
    `${target.file} also holds ${others.join(", ")}; nothing was written`,
    {
      hint: "move it to a file of its own, or pass --keep-files",
      details: { file: target.file, components: others },
    },
  );
}

/** The files that go with the component: its source, its prompt and dedicated tests that reference its symbol. */
export function ownFiles(
  found: RefactorProject,
  target: ComponentTarget,
  refFiles: ReadonlySet<string>,
): ReadonlySet<string> {
  const stem = stemOf(target.name, target.decorator);
  const kind = suffixOf(target.decorator).slice(1);
  return new Set(
    moveCandidates(found.files, target.file, stem, kind, refFiles).filter(
      (path) => !/\.test\.[cm]?tsx?$/u.test(path) || isDedicatedTest(found, path, target),
    ),
  );
}
