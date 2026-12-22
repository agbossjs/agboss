import { flagOption, type CommandHandler } from "../cli/context.js";
import { singleTarget, type ComponentTarget } from "../targets/component-targets.js";
import { argumentsOf, dryRunOf } from "./confirm.js";
import { applyEdits } from "./edits.js";
import { moveCandidates } from "./moves.js";
import { stemOf, suffixOf } from "./names.js";
import { isSource, refactorProjectOf, type RefactorProject } from "./project-files.js";
import { applyWorkspace } from "./transaction.js";
import { unwireEdits, withoutUnusedImport } from "./unwire.js";
import { verifyVirtualProject } from "./verify-virtual.js";
import { VirtualWorkspace } from "./virtual-workspace.js";

/**
 * `agboss remove <target> [--keep-files] (--dry-run | --yes)` (#1625): the component unwired from everything that
 * lists it and its files deleted, in memory first; `agboss check` runs on the result before a byte is written, and a
 * removal that breaks the project (a Path scope slot nobody writes, a dangling route, an orphaned compensation) is
 * `refactor.breaks-graph`, exit 3, with nothing written or deleted.
 */

/** Whether a test file mentions no component but `target`: a test of its own, which goes with it. */
const isDedicatedTest = (
  text: string,
  target: ComponentTarget,
  all: readonly ComponentTarget[],
): boolean =>
  all.every(
    (one) =>
      one.className === target.className || !new RegExp(`\\b${one.className}\\b`, "u").test(text),
  );

/** The files that go with the component: its source, its prompt and the tests of its own. */
function ownFiles(
  found: RefactorProject,
  workspace: VirtualWorkspace,
  target: ComponentTarget,
): ReadonlySet<string> {
  const stem = stemOf(target.name, target.decorator);
  const kind = suffixOf(target.decorator).slice(1);
  return new Set(
    moveCandidates(found.files, target.file, stem, kind).filter(
      (path) =>
        !/\.test\.[cm]?tsx?$/u.test(path) ||
        isDedicatedTest(workspace.read(path) ?? "", target, found.targets),
    ),
  );
}

/** Takes the class out of every other source file that wires it. */
function unwire(
  found: RefactorProject,
  workspace: VirtualWorkspace,
  className: string,
  own: ReadonlySet<string>,
): void {
  for (const path of found.files.filter((one) => isSource(one) && !own.has(one))) {
    const text = workspace.read(path) ?? "";
    const edits = unwireEdits(path, text, className);
    if (edits.length > 0)
      workspace.write(path, withoutUnusedImport(path, applyEdits(text, edits), className));
  }
}

export const handle: CommandHandler = async (context) => {
  const dryRun = dryRunOf(context, "remove");
  const [typed = ""] = argumentsOf(context, "remove", 1);
  const found = refactorProjectOf(context);
  const target = singleTarget(found.targets, typed, "refactor.not-found");
  const workspace = new VirtualWorkspace(found.root);
  const own = flagOption(context.values, "keep-files")
    ? new Set<string>()
    : ownFiles(found, workspace, target);
  unwire(found, workspace, target.className, own);
  for (const path of own) workspace.delete(path);
  const changes = workspace.changes();
  await verifyVirtualProject(workspace, context.io);
  if (!dryRun) applyWorkspace(workspace);
  context.say(
    `${dryRun ? "would remove" : "removed"} ${target.name}: ${String(changes.modified.length)} modified, ${String(changes.deleted.length)} deleted`,
  );
  return { result: { dryRun, ...changes, staleApprovals: [] }, modified: changes.modified };
};
