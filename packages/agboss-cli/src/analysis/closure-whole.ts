import ts from "typescript";
import { isErasedTypeNode } from "./closure-guards.js";
import { compareText } from "./closure-text.js";
import { add, followModule, refuse, type Walk } from "./closure-walk.js";
import { importsOf } from "./module-graph.js";
import { normalizedTextOf } from "./normalize.js";
import { scopeConcern, specifierConcern } from "./resolution.js";
import type { SourceProject } from "./source-project.js";

/**
 * The whole-file walk (#1467): once a file of the project enters a closure that a digest is made of, all of it does. What runs when
 * a file loads is not only its statements of code: a variable's initialiser (`const _ = Object.assign(Judge.prototype, …)`), a
 * class with a decorator, a static block or a computed member, an enum's initialiser, a namespace's body all run, whether or not a
 * name of them is used. And so does every module the file loads: `export … from`, `export * from`, a bare import, an import whose
 * names nothing uses. Each of them is part of the closure, and each file it loads enters whole in its turn.
 */

/** Whether a statement is written with a modifier (`export`, `declare`). */
export const hasModifier = (statement: ts.Statement, kind: ts.SyntaxKind): boolean =>
  ts.canHaveModifiers(statement) &&
  (ts.getModifiers(statement)?.some((one) => one.kind === kind) ?? false);

const isErased = (statement: ts.Statement): boolean =>
  ts.isImportDeclaration(statement) ||
  ts.isImportEqualsDeclaration(statement) ||
  ts.isExportDeclaration(statement) ||
  ts.isNamespaceExportDeclaration(statement) ||
  ts.isInterfaceDeclaration(statement) ||
  ts.isTypeAliasDeclaration(statement) ||
  ts.isEmptyStatement(statement) ||
  hasModifier(statement, ts.SyntaxKind.DeclareKeyword);

/** Whether a statement holds a node the walk started from: it is the root's own text, not another entry. */
const holdsRoot = (walk: Walk, statement: ts.Statement): boolean =>
  walk.roots.some(
    (root) =>
      root.getSourceFile() === statement.getSourceFile() &&
      root.pos >= statement.pos &&
      root.end <= statement.end,
  );

/** The statements of a file the whole walk enters: declarations by text (no place in a file is part of the text), the rest in source order. */
function swept(walk: Walk, source: ts.SourceFile): readonly ts.Statement[] {
  const kept = source.statements.filter(
    (one) =>
      !isErased(one) &&
      !holdsRoot(walk, one) &&
      walk.wholeFiles?.leave?.(one) !== true &&
      walk.opaque?.(one) === undefined,
  );
  const functions = kept
    .filter(ts.isFunctionDeclaration)
    .map((one) => [normalizedTextOf(one), one] as const)
    .sort(([left], [right]) => compareText(left, right));
  return [
    ...functions.map(([, one]) => one),
    ...kept.filter((one) => !ts.isFunctionDeclaration(one)),
  ];
}

/** What a file says of itself does not change from one walk to the next: found once. */
const USED = new WeakMap<SourceProject, Map<ts.SourceFile, ReadonlySet<ts.Symbol>>>();

/** The symbol an identifier of a file's code stands for. */
function symbolOf(checker: ts.TypeChecker, node: ts.Identifier): ts.Symbol | undefined {
  return ts.isShorthandPropertyAssignment(node.parent)
    ? checker.getShorthandAssignmentValueSymbol(node.parent)
    : checker.getSymbolAtLocation(node);
}

/** The symbols the file's code uses as values: an import none of them names is loaded for what it does. */
function usedSymbols(project: SourceProject, source: ts.SourceFile): ReadonlySet<ts.Symbol> {
  const known = USED.get(project)?.get(source);
  // Stryker disable next-line ConditionalExpression: a cache hit returns what the computation below it returns
  if (known !== undefined) return known;
  const used = new Set<ts.Symbol>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (isErasedTypeNode(node)) return;
    const symbol = ts.isIdentifier(node) ? symbolOf(project.checker, node) : undefined;
    if (symbol !== undefined) used.add(symbol);
    ts.forEachChild(node, visit);
  };
  visit(source);
  const byFile = USED.get(project) ?? new Map<ts.SourceFile, ReadonlySet<ts.Symbol>>();
  // Stryker disable next-line CallExpression: storing the result is the cache; without it the next call computes the same set again
  USED.set(project, byFile.set(source, used));
  return used;
}

/** The local names an import declaration binds. */
function bindingsOf(declaration: ts.ImportDeclaration): readonly ts.Identifier[] {
  const clause = declaration.importClause;
  const named = clause?.namedBindings;
  const names = named === undefined || ts.isNamespaceImport(named) ? [] : named.elements;
  return [
    ...(clause?.name === undefined ? [] : [clause.name]),
    ...(named !== undefined && ts.isNamespaceImport(named) ? [named.name] : []),
    ...names.filter((one) => !one.isTypeOnly).map((one) => one.name),
  ];
}

/** Whether an import loads its module for what the module does: bare, kept whatever is used, or none of its names used as a value. */
function isLoadedForEffect(project: SourceProject, declaration: ts.ImportDeclaration): boolean {
  const clause = declaration.importClause;
  if (clause === undefined) return true;
  if (clause.phaseModifier === ts.SyntaxKind.TypeKeyword) return false;
  const used = usedSymbols(project, declaration.getSourceFile());
  return bindingsOf(declaration).every((name) => {
    const symbol = project.checker.getSymbolAtLocation(name);
    return symbol === undefined || !used.has(symbol);
  });
}

const textOf = (node: ts.Expression | undefined): string | undefined =>
  node !== undefined && ts.isStringLiteral(node) ? node.text : undefined;

/** The module a statement loads that no name of the file's code leads to: an `export … from`, an import loaded for what it does, `import x = require(…)`. */
function loadedBy(project: SourceProject, statement: ts.Statement): string | undefined {
  if (ts.isExportDeclaration(statement))
    return statement.isTypeOnly ? undefined : textOf(statement.moduleSpecifier);
  if (ts.isImportDeclaration(statement))
    return isLoadedForEffect(project, statement) ? textOf(statement.moduleSpecifier) : undefined;
  if (
    ts.isImportEqualsDeclaration(statement) &&
    ts.isExternalModuleReference(statement.moduleReference)
  )
    return statement.isTypeOnly ? undefined : textOf(statement.moduleReference.expression);
  return undefined;
}

/** The modules a file loads that no name of its code leads to. */
function followLoaded(walk: Walk, source: ts.SourceFile): void {
  for (const statement of source.statements) {
    const specifier = loadedBy(walk.project, statement);
    if (specifier !== undefined) followModule(walk, source, specifier, "(side-effect)");
  }
}

const CONCERNS = new WeakMap<SourceProject, Map<string, readonly string[]>>();

/** What the compiler may resolve differently from the runtime in a file: a reason per specifier. */
function concernsOf(project: SourceProject, file: string): readonly string[] {
  const known = CONCERNS.get(project)?.get(file);
  // Stryker disable next-line ConditionalExpression: a cache hit returns what the computation below it returns
  if (known !== undefined) return known;
  const found = [
    scopeConcern(project, file),
    ...importsOf(project, file).map((edge) =>
      edge.form === "type" || edge.specifier === undefined
        ? undefined
        : specifierConcern(project, edge),
    ),
  ].flatMap((one) => (one === undefined ? [] : [`${file}: ${one}`]));
  const byFile = CONCERNS.get(project) ?? new Map<string, readonly string[]>();
  // Stryker disable next-line CallExpression: storing the result is the cache; without it the next call computes the same list again
  CONCERNS.set(project, byFile.set(file, found));
  return found;
}

const noteResolutions = (walk: Walk, file: string): void => {
  for (const concern of concernsOf(walk.project, file)) refuse(walk, concern);
};

/** Enters a file whole: its statements, the modules it loads, and notes what the runtime may resolve otherwise than the compiler. */
export function enterWhole(walk: Walk, source: ts.SourceFile, file: string): void {
  noteResolutions(walk, file);
  for (const statement of swept(walk, source)) add(walk, statement, "module");
  followLoaded(walk, source);
}
