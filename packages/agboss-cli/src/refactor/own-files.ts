import { CliError } from "../cli/errors.js";
import type { ComponentTarget } from "../targets/component-targets.js";
import { moveCandidates } from "./moves.js";
import { stemOf, suffixOf } from "./names.js";
import type { RefactorProject } from "./project-files.js";
import { importClosure, referencesOtherFiles } from "./symbol-refs.js";

/** The files `agboss remove` deletes with a component, and when it may not delete them. */

const isTest = (path: string): boolean => /\.test\.[cm]?tsx?$/u.test(path);

/**
 * Whether the component's test tests it alone. What it runs on or depends on is not another component under test:
 * the application, a service, everything the component's file imports.
 */
function isDedicatedTest(found: RefactorProject, path: string, target: ComponentTarget): boolean {
  const used = importClosure(found.project, target.file);
  const other = new Set(
    found.targets
      .filter(
        (one) =>
          !used.has(one.file) && one.decorator !== "Application" && one.decorator !== "Injectable",
      )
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

/**
 * The files that go with the component: its source, its prompt and dedicated tests that reference its symbol.
 * `kept`: its tests that test another component too, which a person has to edit.
 */
export function ownFiles(
  found: RefactorProject,
  target: ComponentTarget,
  refFiles: ReadonlySet<string>,
): { readonly own: ReadonlySet<string>; readonly kept: readonly string[] } {
  const stem = stemOf(target.name, target.decorator);
  const kind = suffixOf(target.decorator).slice(1);
  const own = new Set<string>();
  const kept: string[] = [];
  for (const path of moveCandidates(found.files, target.file, stem, kind, refFiles)) {
    if (!isTest(path) || isDedicatedTest(found, path, target)) own.add(path);
    else kept.push(path);
  }
  return { own, kept };
}
