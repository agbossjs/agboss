import ts from "typescript";
import type { SourceProject } from "../analysis/source-project.js";
import { flagOption, textOption, type CommandHandler } from "../cli/context.js";
import { singleTarget, type ComponentTarget } from "../targets/component-targets.js";
import { targetsInWorkflow } from "../targets/workflow-scope.js";
import { argumentsOf, dryRunOf } from "./confirm.js";
import { applyEdits } from "./edits.js";
import { moveCandidates } from "./moves.js";
import { stemOf, suffixOf } from "./names.js";
import { isSource, refactorProjectOf, type RefactorProject } from "./project-files.js";
import { signedIntentIdsOf, staleApprovalsOf } from "./rename-data.js";
import { findTargetReferences, type SymbolReference } from "./symbol-refs.js";
import { applyWorkspace } from "./transaction.js";
import { unwireEdits, withoutUnusedImport } from "./unwire.js";
import { verifyVirtualProject } from "./verify-virtual.js";
import { VirtualWorkspace } from "./virtual-workspace.js";

/**
 * `agboss remove <target> [--workflow <name>] [--keep-files] (--dry-run | --yes)` (#1625): resolves references via the
 * TypeScript language service so removing one component never unwires or deletes files belonging to another workflow
 * sharing the same name or class name.
 */

const REVIEW = "agboss eval review --list --json";

/** Resolved component files that `path` imports/references by symbol (never bare className). */
function referencedComponentFiles(
  project: SourceProject,
  path: string,
  otherFiles: ReadonlySet<string>,
): boolean {
  const source = project.sourceFile(path);
  if (source === undefined) return false;
  const { checker } = project;
  let shared = false;
  const scan = (node: ts.Node): void => {
    if (shared) return;
    if (ts.isImportDeclaration(node) || ts.isImportSpecifier(node)) return;
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol !== undefined) {
        const resolved =
          symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
        if (
          (resolved.declarations ?? []).some((decl) => {
            const declPath = project.pathOf(decl.getSourceFile());
            return declPath !== undefined && otherFiles.has(declPath);
          })
        ) {
          shared = true;
          return;
        }
      }
    }
    ts.forEachChild(node, scan);
  };
  ts.forEachChild(source, scan);
  return shared;
}

/** Whether a test file references no other component besides `target` (checked by resolved symbol, not bare name). */
function isDedicatedTest(found: RefactorProject, path: string, target: ComponentTarget): boolean {
  const otherFiles = new Set(
    found.targets.filter((one) => one.file !== target.file).map((one) => one.file),
  );
  if (otherFiles.size === 0) return true;
  return !referencedComponentFiles(found.project, path, otherFiles);
}

/** The files that go with the component: its source, its prompt and dedicated tests that reference its symbol. */
function ownFiles(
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

/** Whether a source edit overlaps a resolved reference span of `target`. */
const touchesRef = (
  editStart: number,
  editEnd: number,
  refs: readonly SymbolReference[],
): boolean => refs.some((ref) => ref.start >= editStart && ref.end <= editEnd);

/** Takes `target`'s symbol out of every other source file that actually references it. */
function unwire(
  found: RefactorProject,
  workspace: VirtualWorkspace,
  target: ComponentTarget,
  own: ReadonlySet<string>,
  refs: readonly SymbolReference[],
): void {
  const byFile = new Map<string, SymbolReference[]>();
  for (const ref of refs) {
    if (own.has(ref.file) || !isSource(ref.file)) continue;
    const list = byFile.get(ref.file) ?? [];
    list.push(ref);
    byFile.set(ref.file, list);
  }
  for (const [path, fileRefs] of byFile) {
    if (!found.files.includes(path)) continue;
    const text = workspace.read(path) ?? "";
    const edits = unwireEdits(path, text, target.className).filter((edit) =>
      touchesRef(edit.start, edit.end, fileRefs),
    );
    if (edits.length > 0)
      workspace.write(path, withoutUnusedImport(path, applyEdits(text, edits), target.className));
  }
}

/** Whether `text` contains an exact AST string literal equal to `name` (ignores comments and substrings). */
function hasExactStringLiteral(path: string, text: string, name: string): boolean {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  let found = false;
  const scan = (node: ts.Node): void => {
    if (found) return;
    if (ts.isStringLiteralLike(node) && node.text === name) {
      found = true;
      return;
    }
    ts.forEachChild(node, scan);
  };
  ts.forEachChild(source, scan);
  return found;
}

/** Eval suites referencing `target` by resolved symbol or exact string literal, captured before unwiring. */
function suitesReferencing(
  found: RefactorProject,
  workspace: VirtualWorkspace,
  target: ComponentTarget,
  refFiles: ReadonlySet<string>,
): readonly string[] {
  return found.files.filter((file) => {
    if (!/\.eval-suite\.[cm]?tsx?$/u.test(file)) return false;
    if (refFiles.has(file)) return true;
    return hasExactStringLiteral(file, workspace.read(file) ?? "", target.name);
  });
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
  const refs = findTargetReferences(found.project, workspace, target);
  const refFiles = new Set(refs.map((ref) => ref.file));
  // Capture matching eval suites before unwire edits their decorator arrays.
  const suites = suitesReferencing(found, workspace, target, refFiles);
  const own = flagOption(context.values, "keep-files")
    ? new Set<string>()
    : ownFiles(found, target, refFiles);
  unwire(found, workspace, target, own, refs);
  for (const path of own) workspace.delete(path);
  const changes = workspace.changes();
  await verifyVirtualProject(workspace, context.io);
  if (!dryRun) applyWorkspace(workspace);
  const stale = staleApprovalsOf(workspace, suites, signedIntentIdsOf(workspace, target.name));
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
