import ts from "typescript";
import { hasModifier } from "../../analysis/closure-whole.js";
import { present } from "../../analysis/present.js";
import { frameworkImportOf, type SourceComponent } from "../../analysis/components.js";
import { problemOf, type Run } from "./types.js";

/**
 * What a suite file may be (#1467, ADR-0038). The loader imports every `eval-suites/*.eval-suite.(ts|mts|js|mjs)` and takes each
 * exported value that is an `@EvalSuite` class; the analyzer reads the decorated classes it finds. A file the two read
 * differently is a way to run code the digests never saw, so a suite file is held to one strict shape: TypeScript, with at least
 * one suite, every suite class decorated and exported where it is declared, and nothing else exported — no re-export, no
 * `export *`, no `EvalSuite(…)` called as a function (it names a class the analyzer does not see).
 */

const SOURCE = /\.m?ts$/;

const isExported = (statement: ts.Statement): boolean =>
  hasModifier(statement, ts.SyntaxKind.ExportKeyword);

/** Whether a node is `EvalSuite` of the framework, however it is imported: a local name, or a member of a namespace. */
function isEvalSuiteName(node: ts.Node, file: ts.SourceFile): boolean {
  if (ts.isIdentifier(node))
    return frameworkImportOf(file, node.text) === "EvalSuite" && !ts.isImportSpecifier(node.parent);
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "EvalSuite";
  // an element access: the nodes asked about are names, property accesses and element accesses
  const { argumentExpression } = node as ts.ElementAccessExpression;
  return (argumentExpression as { readonly text?: string }).text === "EvalSuite";
}

/** Whether `EvalSuite` stands where a decorator calls it: `@EvalSuite({ … })`. */
const isDecoratorUse = (node: ts.Node): boolean =>
  (ts.isCallExpression(node.parent) &&
    node.parent.expression === node &&
    ts.isDecorator(node.parent.parent)) ||
  ts.isDecorator(node.parent);

/** The uses of `EvalSuite` in a file that are not a decorator. */
function looseUses(file: ts.SourceFile): number {
  let loose = 0;
  const visit = (node: ts.Node): void => {
    if (
      (ts.isIdentifier(node) ||
        ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node)) &&
      isEvalSuiteName(node, file) &&
      !isDecoratorUse(node) &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
    )
      loose += 1;
    ts.forEachChild(node, visit);
  };
  visit(file);
  return loose;
}

/** What an export declaration exports that the loader could take for a suite: a list, a re-export; none for `export type` and `export {}`. */
function exportDeclarationStray(statement: ts.ExportDeclaration): string | undefined {
  const { exportClause } = statement;
  const empty =
    exportClause !== undefined &&
    ts.isNamedExports(exportClause) &&
    exportClause.elements.length === 0 &&
    statement.moduleSpecifier === undefined;
  if (statement.isTypeOnly || empty) return undefined;
  return statement.moduleSpecifier === undefined ? "an export list" : "a re-export";
}

/** What a top-level statement exports that the loader could take for a suite and the analyzer does not read as one. */
function strayExport(statement: ts.Statement, suites: ReadonlySet<ts.Node>): string | undefined {
  if (ts.isExportAssignment(statement)) return "an export assignment";
  if (ts.isExportDeclaration(statement)) return exportDeclarationStray(statement);
  const isType = ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement);
  if (!isExported(statement) || suites.has(statement) || isType) return undefined;
  return ts.isClassDeclaration(statement)
    ? "a class that is not an @EvalSuite class"
    : "a declaration";
}

/** Checks one suite file against the shape; each way it is not that is a problem. */
function checkSuiteFile(run: Run, path: string, suites: readonly SourceComponent[]): void {
  // a suite file is a file of the project
  const file = present(run.project.sourceFile(path));
  const declared = new Set<ts.Node>(suites.map((one) => one.declaration));
  if (suites.length === 0)
    problemOf(
      run,
      path,
      "the suite file has no @EvalSuite class: the loader would still run its code",
    );
  for (const suite of suites)
    if (!isExported(suite.declaration))
      problemOf(
        run,
        path,
        `${suite.className} is an @EvalSuite class that is not exported where it is declared`,
      );
  for (const statement of file.statements) {
    const stray = strayExport(statement, declared);
    if (stray !== undefined)
      problemOf(
        run,
        path,
        `the suite file exports ${stray}: a suite file exports its @EvalSuite classes and nothing else`,
      );
  }
  if (looseUses(file) > 0)
    problemOf(
      run,
      path,
      "EvalSuite is used other than as a decorator: the class it makes is not one the digests read",
    );
}

/** Holds every suite file to the shape: TypeScript, and nothing the loader reads that the digests do not. */
export function checkSuiteFiles(run: Run, paths: readonly string[]): void {
  for (const path of paths) {
    if (!SOURCE.test(path)) {
      problemOf(
        run,
        path,
        "the suite file is JavaScript: it is not analysed, so its code cannot be digested",
      );
      continue;
    }
    checkSuiteFile(
      run,
      path,
      run.components.filter((one) => one.decorator === "EvalSuite" && one.file === path),
    );
  }
}
