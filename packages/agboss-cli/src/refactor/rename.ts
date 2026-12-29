import { commandLineOf } from "../cli/command-line.js";
import { textOption, type CommandHandler, type CommandOutcome } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { argumentsOf, dryRunOf } from "./confirm.js";
import { nameLiteralOf, singleTarget, type ComponentTarget } from "../targets/component-targets.js";
import { targetsInWorkflow } from "../targets/workflow-scope.js";
import { applyEdits, byFile, type Edit } from "./edits.js";
import { moveCandidates, planMoves } from "./moves.js";
import { pascalOf, stemOf, suffixOf, validNewName } from "./names.js";
import { isSource, refactorProjectOf, type RefactorProject } from "./project-files.js";
import {
  ambiguousDataOf,
  moveWorkflowIntents,
  renameInCassettes,
  renameInIntents,
  staleApprovalsOf,
} from "./rename-data.js";
import { renameInScripts } from "./rename-scripts.js";
import { specifierEdits } from "./specifiers.js";
import { findAliasedImports, findTargetReferences, type SymbolReference } from "./symbol-refs.js";
import { renameEdits } from "./ts-rename.js";
import { applyWorkspace } from "./transaction.js";
import { verifyVirtualProject } from "./verify-virtual.js";
import { VirtualWorkspace } from "./virtual-workspace.js";

/**
 * `agboss rename <target> <newName> (--dry-run | --yes)` (#1625): the component or workflow renamed across the project
 * in memory, checked as the compiler would see it, and only then written, all or nothing.
 */

/** The class name the new name makes: Pascal case of it, when the class is named as its component is. */
const classNameFor = (target: ComponentTarget, newName: string): string =>
  target.className === pascalOf(target.name) ? pascalOf(newName) : target.className;

/** A name or class the rename would make that the project already has: `scaffold.conflict` (exit 4). */
function refuseTaken(found: RefactorProject, target: ComponentTarget, newName: string): void {
  const newClass = classNameFor(target, newName);
  const taken = found.targets.find(
    (one) => one.name === newName || (newClass !== target.className && one.className === newClass),
  );
  if (taken !== undefined)
    throw new CliError(
      "conflict",
      "scaffold.conflict",
      `${taken.file} already has a component named ${newName}`,
    );
}

/** The edits of the class and of the decorator's `name`, applied to the workspace. */
function renameCode(
  workspace: VirtualWorkspace,
  target: ComponentTarget,
  newName: string,
  refs: readonly SymbolReference[],
): void {
  const newClass = classNameFor(target, newName);
  const literal = nameLiteralOf(target.decoratorNode);
  const edits: Edit[] = [
    ...(newClass === target.className ? [] : renameEdits(refs, newClass)),
    ...(literal === undefined
      ? []
      : [
          {
            file: target.file,
            start: literal.getStart() + 1,
            end: literal.getEnd() - 1,
            text: newName,
          },
        ]),
  ];
  for (const [file, group] of byFile(edits))
    workspace.write(file, applyEdits(workspace.read(file) ?? "", group));
}

/** The files that move with the component, and every relative path that names one of them, followed. */
function moveFiles(
  found: RefactorProject,
  workspace: VirtualWorkspace,
  target: ComponentTarget,
  newName: string,
  refFiles: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const oldStem = stemOf(target.name, target.decorator);
  const kind = suffixOf(target.decorator).slice(1);
  const candidates = moveCandidates(found.files, target.file, oldStem, kind, refFiles);
  const { moves, conflicts } = planMoves(
    workspace,
    candidates,
    oldStem,
    stemOf(newName, target.decorator),
  );
  if (conflicts.length > 0)
    throw new CliError("conflict", "scaffold.conflict", `${conflicts.join(", ")} already exists`);
  for (const path of new Set([...found.files, ...moves.keys()])) {
    const text = workspace.read(path);
    if (text === undefined || (!isSource(path) && !moves.has(path))) continue;
    const next = moves.get(path) ?? path;
    const fixed = isSource(path) ? applyEdits(text, specifierEdits(path, next, text, moves)) : text;
    if (next !== path) workspace.move(path, next, fixed);
    else if (fixed !== text) workspace.write(path, fixed);
  }
  return moves;
}

/** What a rename made, for its report. */
interface Planned {
  readonly target: ComponentTarget;
  readonly workspace: VirtualWorkspace;
  readonly cassettes: ReturnType<typeof renameInCassettes>;
  readonly signed: readonly string[];
  readonly checkByHand: readonly string[];
}

/** The rename in memory: code, files, cassettes and draft intents; nothing is on the disk. */
function plan(
  found: RefactorProject,
  typed: string,
  newName: string,
  only: string | undefined,
): Planned {
  const scoped =
    only === undefined
      ? found.targets
      : targetsInWorkflow(found.project, found.targets, only, "refactor.not-found");
  const target = singleTarget(scoped, typed, "refactor.not-found");
  validNewName(newName, target.decorator);
  refuseTaken(found, target, newName);
  const workspace = new VirtualWorkspace(found.root);
  const refs = findTargetReferences(found.project, workspace, target);
  const refFiles = new Set(refs.map((r) => r.file));
  const aliased = findAliasedImports(found.project, target);
  renameCode(workspace, target, newName, refs);
  const moves = moveFiles(found, workspace, target, newName, refFiles);
  const sharesName = found.targets.some(
    (one) => one.file !== target.file && one.name === target.name,
  );
  if ((only !== undefined || sharesName) && target.decorator !== "Workflow") {
    const scripts = renameInScripts(workspace, moves, target.name, newName, false);
    const byHand = [...ambiguousDataOf(workspace, target.name), ...aliased, ...scripts];
    return {
      target,
      workspace,
      cassettes: { renamed: [], stale: [] },
      signed: [],
      checkByHand: [...new Set(byHand)].sort(),
    };
  }
  renameInScripts(workspace, moves, target.name, newName, true);
  const cassettes = renameInCassettes(workspace, target.name, newName);
  const intents = renameInIntents(workspace, target.name, newName);
  const moved =
    target.decorator === "Workflow"
      ? moveWorkflowIntents(workspace, target.name, newName)
      : undefined;
  return {
    target,
    workspace,
    cassettes,
    signed: [...intents.signed, ...(moved?.signed ?? [])],
    checkByHand: aliased,
  };
}

const REVIEW = "agboss eval review --list --json";

/** The report of a rename. */
function outcomeOf(dryRun: boolean, newName: string, made: Planned): CommandOutcome {
  const { workspace, target, cassettes, checkByHand } = made;
  const changes = workspace.changes();
  const suites = [...changes.modified, ...changes.created].filter((file) =>
    /\.eval-suite\.[cm]?tsx?$/u.test(file),
  );
  const stale = staleApprovalsOf(workspace, suites, made.signed);
  const staleWarn =
    stale.length === 0
      ? []
      : [`${String(stale.length)} signed approvals name what changed: ${REVIEW}`];
  const handWarn =
    checkByHand.length === 0
      ? []
      : [`check by hand: ${checkByHand.join(", ")} (ambiguous across workflows)`];
  const cassetteWarn = cassettes.stale.map(
    (file) =>
      `${file} records ${target.name} in a reply: ${commandLineOf("test", [
        ["vcr", "record-stale"],
        ["vcr-node", newName],
      ])}`,
  );
  return {
    result: {
      dryRun,
      ...changes,
      staleApprovals: stale,
      staleCassettes: cassettes.stale,
      ...(checkByHand.length === 0 ? {} : { checkByHand }),
      ...(stale.length === 0 ? {} : { nextCommand: REVIEW }),
    },
    warnings: [...staleWarn, ...handWarn, ...cassetteWarn],
    created: changes.created,
    modified: changes.modified,
  };
}

export const handle: CommandHandler = async (context) => {
  const dryRun = dryRunOf(context, "rename");
  const [typed = "", newName = ""] = argumentsOf(context, "rename", 2);
  const made = plan(
    refactorProjectOf(context),
    typed,
    newName,
    textOption(context.values, "workflow"),
  );
  await verifyVirtualProject(made.workspace, context.io);
  // Compute stale approvals (reads ledger + intent changes) before writing anything to disk.
  const outcome = outcomeOf(dryRun, newName, made);
  if (!dryRun) applyWorkspace(made.workspace);
  const { modified, created } = outcome;
  context.say(
    `${dryRun ? "would rename" : "renamed"} ${made.target.name} to ${newName}: ${String(modified?.length)} modified, ${String(created?.length)} created`,
  );
  return outcome;
};
