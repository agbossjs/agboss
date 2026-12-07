import ts from "typescript";
import { isTopLevelCode, kindOf, nameOf } from "./closure-entry.js";
import { externalLine, isSideEffectImport } from "./closure-imports.js";
import type { ClosureEntry, ClosureOptions, NodesClosure } from "./closure-types.js";
import { canonicalOrder, compareText } from "./closure-text.js";
import { enterWhole } from "./closure-whole.js";
import { present } from "./present.js";
import { importTargetOf } from "./module-graph.js";
import { normalizedTextOf } from "./normalize.js";
import type { SourceProject } from "./source-project.js";

/** The state of a walk and the operations that grow it: entries, files, bare imports, whole modules (#997, #1467). */

/** The mutable state of one walk. */
export interface Walk {
  readonly project: SourceProject;
  readonly entries: Map<ts.Statement, ClosureEntry>;
  readonly queue: ts.Statement[];
  readonly files: Set<string>;
  readonly externals: Set<string>;
  /** Why the closure may not be vouched for: each once, in the order met (`refuse`). */
  readonly reasons: Set<string>;
  readonly opaqueMarkers: Set<string>;
  /** The nodes a `closureOfNodes` walk started from: a declaration inside one is the node's own text, not another entry. */
  roots: readonly ts.Node[];
  readonly boundary?: (statement: ts.Statement) => boolean;
  readonly opaque?: (statement: ts.Statement) => string | undefined;
  readonly vouch?: ClosureOptions["vouch"];
  readonly wholeFiles?: ClosureOptions["wholeFiles"];
}

/** The closure cannot be vouched for: it is not complete, and says why. */
export const refuse = (walk: Walk, reason: string): void => {
  walk.reasons.add(reason);
};

export function add(walk: Walk, statement: ts.Statement, via: ClosureEntry["via"]): void {
  const file = walk.project.pathOf(statement.getSourceFile());
  if (file === undefined || walk.entries.has(statement)) return;
  const marker = via === "root" ? undefined : walk.opaque?.(statement);
  if (marker !== undefined) {
    walk.opaqueMarkers.add(marker);
    return;
  }
  walk.entries.set(statement, {
    file,
    name: nameOf(statement),
    kind: kindOf(statement),
    via,
    statement,
  });
  walk.queue.push(statement);
  enterFile(walk, statement.getSourceFile(), file);
}

/** A file's first entry brings its top-level code and its bare imports in with it; a whole-file walk brings the whole file. */
export function enterFile(walk: Walk, source: ts.SourceFile, file: string): void {
  if (walk.files.has(file)) return;
  walk.files.add(file);
  if (walk.wholeFiles !== undefined) {
    enterWhole(walk, source, file, walk.wholeFiles);
    return;
  }
  for (const statement of source.statements) {
    if (isTopLevelCode(statement)) add(walk, statement, "toplevel");
    else if (isSideEffectImport(statement) && ts.isStringLiteral(statement.moduleSpecifier))
      followModule(walk, source, statement.moduleSpecifier.text, "(side-effect)");
  }
}

/** A module named by a bare import, a dynamic import or a `require`: the project's, whole; another, as an external. */
export function followModule(
  walk: Walk,
  from: ts.SourceFile,
  specifier: string,
  name: string,
): void {
  const target = importTargetOf(walk.project, from, specifier);
  if (target.kind === "project") addModule(walk, target.path);
  // a module that is no file of the project has an external line
  else walk.externals.add(present(externalLine(walk.project, from, specifier, name)));
}

/**
 * A whole module: its declarations in the canonical order (by normalized text — no place in a file
 * is part of the text), then its top-level code in source order.
 */
export const addModule = (walk: Walk, path: string): void => {
  // every caller has the project's own path of a file the program read
  const source = present(walk.project.sourceFile(path));
  if (walk.wholeFiles !== undefined) {
    enterFile(walk, source, path);
    return;
  }
  const declarations = source.statements
    .filter((one) => !isTopLevelCode(one))
    .map((one) => [normalizedTextOf(one), one] as const)
    .sort(([left], [right]) => compareText(left, right));
  for (const [, statement] of declarations) add(walk, statement, "module");
  // what is left is the code that runs when the file loads, in source order
  for (const statement of source.statements) add(walk, statement, "module");
};

export const walkOf = (project: SourceProject, options: ClosureOptions): Walk => ({
  project,
  entries: new Map(),
  queue: [],
  files: new Set(),
  externals: new Set(),
  reasons: new Set(),
  opaqueMarkers: new Set(),
  roots: [],
  ...options,
});

/** What a walk found, in the canonical order. */
export function resultOf(walk: Walk): NodesClosure {
  const entries = canonicalOrder(
    [...walk.entries.values()],
    [...walk.files],
    walk.wholeFiles !== undefined,
  );
  return {
    entries,
    files: [...new Set(entries.map((one) => one.file))].sort(),
    complete: walk.reasons.size === 0,
    reasons: [...walk.reasons],
    externals: [...walk.externals].sort(),
    opaque: [...walk.opaqueMarkers].sort(),
  };
}
