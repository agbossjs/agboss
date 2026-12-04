import ts from "typescript";
import type { ClosureEntry, NodesClosure } from "./closure-types.js";
import { isTopLevelCode } from "./closure-entry.js";
import { normalizedTextOf } from "./normalize.js";

/** The order of two texts by their code units: the order a declaration is put in (no place in a file is part of the text). */
export const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * The canonical order of a closure's entries (decision 80 of #1453): declarations in the order the
 * walk met them from the root — by reference, not by place in a file — and then the top-level code
 * that runs on load, file by file (files in the order the walk entered them), in source order.
 */
export function canonicalOrder(
  all: readonly ClosureEntry[],
  files: readonly string[],
  whole: boolean,
): ClosureEntry[] {
  // a whole-file walk (#1467): a variable's initialiser, an enum, a class with a static block run when the file loads, in the
  // order the file has them: only a function is a declaration with no order
  const runs = (one: ClosureEntry): boolean =>
    whole
      ? one.via !== "root" && !ts.isFunctionDeclaration(one.statement)
      : isTopLevelCode(one.statement) && one.via !== "root" && one.via !== "reference";
  const placed = all
    .filter(runs)
    .map((entry) => ({ entry, file: files.indexOf(entry.file), at: entry.statement.pos }))
    .sort((left, right) => left.file - right.file || left.at - right.at);
  return [...all.filter((one) => !runs(one)), ...placed.map((one) => one.entry)];
}

/** A statement that is no code of the closure's: an import, an export list, a type. */
const isErasedStatement = (statement: ts.Statement): boolean =>
  ts.isImportDeclaration(statement) ||
  ts.isImportEqualsDeclaration(statement) ||
  ts.isExportDeclaration(statement) ||
  ts.isInterfaceDeclaration(statement) ||
  ts.isTypeAliasDeclaration(statement);

/**
 * The normalized text of a whole closure (decision 80 of #1453): the normalized code of every entry
 * in the canonical order, with no file path, no name header and no type; then the external imports.
 * Moving a helper to another file, or reordering helpers, changes nothing; changing what code does does.
 */
export const normalizedClosureText = (
  closure: Pick<NodesClosure, "entries" | "externals" | "opaque">,
): string =>
  [
    ...closure.entries
      .filter((one) => !isErasedStatement(one.statement))
      .map((one) => normalizedTextOf(one.statement)),
    ...closure.externals.map((line) => `external ${line}`),
    // a component the walk did not enter (#1467): the text says it was there, never what it holds
    ...closure.opaque.map((marker) => `opaque ${marker}`),
  ].join("\n");
