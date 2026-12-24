import ts from "typescript";
import type { SourceProject } from "../analysis/source-project.js";
import { closestName } from "../cli/did-you-mean.js";
import { CliError } from "../cli/errors.js";
import type { ComponentTarget } from "./component-targets.js";

/**
 * The targets belonging to one `@Workflow` (#1625): resolved by following only the imported bindings actually
 * referenced in each file (via `checker.getAliasedSymbol`), so shared barrel files never pull in another workflow's
 * re-exports, and traversal stops at other `@Workflow` declarations.
 */
function referencedFilesOf(project: SourceProject, path: string): ReadonlySet<string> {
  const file = project.sourceFile(path);
  if (file === undefined) return new Set();
  const found = new Set<string>();
  const { checker } = project;
  const follow = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isImportSpecifier(node)) return;
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol === undefined) return;
      const target =
        symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      for (const decl of target.declarations ?? []) {
        const targetPath = project.pathOf(decl.getSourceFile());
        if (targetPath !== undefined && targetPath !== path) found.add(targetPath);
      }
      return;
    }
    ts.forEachChild(node, follow);
  };
  ts.forEachChild(file, follow);
  return found;
}

export interface WorkflowScope {
  readonly targets: readonly ComponentTarget[];
  readonly files: ReadonlySet<string>;
}

/** Targets and all non-other-workflow files (including plain helpers) reachable from `workflowName`. */
export function workflowScopeOf(
  project: SourceProject,
  all: readonly ComponentTarget[],
  workflowName: string,
  code: string,
): WorkflowScope {
  const workflows = all.filter((one) => one.decorator === "Workflow");
  const workflow = workflows.find(
    (one) => one.name === workflowName || one.className === workflowName,
  );
  if (workflow === undefined) {
    const closest = closestName(
      workflowName,
      workflows.flatMap((one) => [one.name, one.className]),
    );
    throw new CliError("usage", code, `no workflow of the project is named ${workflowName}`, {
      ...(closest === undefined
        ? {}
        : { hint: `Did you mean "${closest}"?`, details: { closest } }),
    });
  }
  const otherWorkflowFiles = new Set(
    workflows.filter((one) => one.file !== workflow.file).map((one) => one.file),
  );
  const visited = new Set([workflow.file]);
  const queue = [workflow.file];
  for (const current of queue) {
    for (const next of referencedFilesOf(project, current)) {
      if (visited.has(next) || otherWorkflowFiles.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return { targets: all.filter((one) => visited.has(one.file)), files: visited };
}

export function targetsInWorkflow(
  project: SourceProject,
  all: readonly ComponentTarget[],
  workflowName: string,
  code: string,
): readonly ComponentTarget[] {
  return workflowScopeOf(project, all, workflowName, code).targets;
}
