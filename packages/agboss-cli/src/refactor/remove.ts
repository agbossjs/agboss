import ts from "typescript";
import { flagOption, textOption, type CommandHandler } from "../cli/context.js";
import { singleTarget, type ComponentTarget } from "../targets/component-targets.js";
import { targetsInWorkflow } from "../targets/workflow-scope.js";
import { argumentsOf, dryRunOf } from "./confirm.js";
import { applyEdits } from "./edits.js";
import { moveCandidates } from "./moves.js";
import { stemOf, suffixOf } from "./names.js";
import { isSource, refactorProjectOf, type RefactorProject } from "./project-files.js";
import { signedIntentIdsOf, staleApprovalsOf } from "./rename-data.js";
import { applyWorkspace } from "./transaction.js";
import { unwireEdits, withoutUnusedImport } from "./unwire.js";
import { verifyVirtualProject } from "./verify-virtual.js";
import { VirtualWorkspace } from "./virtual-workspace.js";

/**
 * `agboss remove <target> [--workflow <name>] [--keep-files] (--dry-run | --yes)` (#1625): the component unwired from everything that
 * lists it and its files deleted, in memory first; `agboss check` runs on the result before a byte is written, and a
 * removal that breaks the project (a Path scope slot nobody writes, a dangling route, an orphaned compensation) is
 * `refactor.breaks-graph`, exit 3, with nothing written or deleted.
 */

const REVIEW = "agboss eval review --list --json";

/** Whether a test file references no other component identifier (comments and strings ignored). */
function isDedicatedTest(
  path: string,
  text: string,
  target: ComponentTarget,
  all: readonly ComponentTarget[],
): boolean {
  const others = new Set(
    all.filter((one) => one.className !== target.className).map((one) => one.className),
  );
  if (others.size === 0) return true;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  let shared = false;
  const scan = (node: ts.Node): void => {
    if (shared) return;
    if (ts.isIdentifier(node) && others.has(node.text)) {
      shared = true;
      return;
    }
    ts.forEachChild(node, scan);
  };
  scan(source);
  return !shared;
}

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
        isDedicatedTest(path, workspace.read(path) ?? "", target, found.targets),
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

/** The signed approvals this removal leaves stale: intents scoped to it and suites that mention it. */
function staleForRemoval(
  found: RefactorProject,
  workspace: VirtualWorkspace,
  target: ComponentTarget,
): readonly string[] {
  const suites = found.files.filter((file) => {
    if (!/\.eval-suite\.[cm]?tsx?$/u.test(file)) return false;
    const text = workspace.read(file) ?? "";
    return text.includes(target.name) || text.includes(target.className);
  });
  return staleApprovalsOf(workspace, suites, signedIntentIdsOf(workspace, target.name));
}

export const handle: CommandHandler = async (context) => {
  const dryRun = dryRunOf(context, "remove");
  const [typed = ""] = argumentsOf(context, "remove", 1);
  const only = textOption(context.values, "workflow");
  const found = refactorProjectOf(context);
  const scoped =
    only === undefined
      ? found.targets
      : targetsInWorkflow(found.project, found.targets, only, "refactor.not-found");
  const target = singleTarget(scoped, typed, "refactor.not-found");
  const workspace = new VirtualWorkspace(found.root);
  const own = flagOption(context.values, "keep-files")
    ? new Set<string>()
    : ownFiles(found, workspace, target);
  unwire(found, workspace, target.className, own);
  for (const path of own) workspace.delete(path);
  const changes = workspace.changes();
  await verifyVirtualProject(workspace, context.io);
  if (!dryRun) applyWorkspace(workspace);
  const stale = staleForRemoval(found, workspace, target);
  context.say(
    `${dryRun ? "would remove" : "removed"} ${target.name}: ${String(changes.modified.length)} modified, ${String(changes.deleted.length)} deleted`,
  );
  return {
    result: {
      dryRun,
      ...changes,
      staleApprovals: stale,
      ...(stale.length === 0 ? {} : { nextCommand: REVIEW }),
    },
    warnings:
      stale.length === 0
        ? []
        : [`${String(stale.length)} signed approvals name what changed: ${REVIEW}`],
    modified: changes.modified,
  };
};
