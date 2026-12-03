import ts from "typescript";
import { importTargetOf } from "./module-graph.js";
import { normalizedTextOf } from "./normalize.js";
import type { SourceProject } from "./source-project.js";

/**
 * The closure of a symbol (#997, wave 1a; decision 50 of #1453): the top-level declaration it is,
 * and every top-level declaration of the project it refers to, transitively — a class, a function,
 * a constant, a type — resolved by the checker, through aliases and barrels. A reference the
 * checker cannot follow (an alias with no target), a namespace used as a value, or a dynamic
 * `import("./x.js")` falls back to the whole module: its every top-level statement. A dynamic import
 * whose argument is not a literal cannot be followed at all: the closure says so (`complete`).
 * Third-party packages, Node built-ins and the framework are not followed: they are the project's
 * dependencies, not its source. The component source digest (#1466) hashes it; the manifests
 * (#863, #1461) use that digest.
 */

/** What a top-level declaration is. */
export type EntryKind =
  "class" | "function" | "variable" | "enum" | "interface" | "type" | "namespace" | "other";

/** One top-level declaration of a closure; `via` says how it got in. */
export interface ClosureEntry {
  readonly file: string;
  /** The declared name; the names of a `const a, b` joined by a comma; `default` for `export default <expression>`. */
  readonly name: string;
  readonly kind: EntryKind;
  readonly via: "root" | "reference" | "module";
  readonly statement: ts.Statement;
}

/** The closure of one declaration. */
export interface Closure {
  readonly root: ClosureEntry;
  /** Every entry, the root included, by file then by position. */
  readonly entries: readonly ClosureEntry[];
  /** The files the entries are in, sorted. */
  readonly files: readonly string[];
  /** False when a dynamic import with a computed argument was met: the closure may miss code. */
  readonly complete: boolean;
}

function kindOf(statement: ts.Statement): EntryKind {
  if (ts.isClassDeclaration(statement)) return "class";
  if (ts.isFunctionDeclaration(statement)) return "function";
  if (ts.isVariableStatement(statement)) return "variable";
  if (ts.isEnumDeclaration(statement)) return "enum";
  if (ts.isInterfaceDeclaration(statement)) return "interface";
  if (ts.isTypeAliasDeclaration(statement)) return "type";
  return ts.isModuleDeclaration(statement) ? "namespace" : "other";
}

function nameOf(statement: ts.Statement): string {
  if (ts.isVariableStatement(statement))
    return statement.declarationList.declarations.map((one) => one.name.getText()).join(",");
  const named = statement as ts.Statement & { name?: ts.Node };
  return named.name?.getText() ?? "default";
}

/** The mutable state of one walk. */
interface Walk {
  readonly project: SourceProject;
  readonly entries: Map<ts.Statement, ClosureEntry>;
  readonly queue: ts.Statement[];
  complete: boolean;
  readonly boundary?: (statement: ts.Statement) => boolean;
}

/** How a closure is walked. */
export interface ClosureOptions {
  /**
   * A statement the walk enters but does not look inside: it is an entry of the closure, and what it
   * refers to is not followed — another component, whose own closure is its own (#1460). The root is never a boundary.
   */
  readonly boundary?: (statement: ts.Statement) => boolean;
}

function add(walk: Walk, statement: ts.Statement, via: ClosureEntry["via"]): void {
  const file = walk.project.pathOf(statement.getSourceFile());
  if (file === undefined || walk.entries.has(statement)) return;
  walk.entries.set(statement, {
    file,
    name: nameOf(statement),
    kind: kindOf(statement),
    via,
    statement,
  });
  walk.queue.push(statement);
}

const addModule = (walk: Walk, path: string): void => {
  for (const statement of walk.project.sourceFile(path)?.statements ?? [])
    add(walk, statement, "module");
};

/** The top-level statement a declaration is part of. */
const topLevelOf = (node: ts.Node): ts.Statement | undefined =>
  ts.findAncestor(node, (one) => ts.isSourceFile(one.parent)) as ts.Statement | undefined;

/** The module an import alias names, when it is a file of the project. */
function aliasModuleOf(walk: Walk, alias: ts.Declaration): string | undefined {
  const declaration = ts.findAncestor(alias, ts.isImportDeclaration);
  if (declaration === undefined || !ts.isStringLiteral(declaration.moduleSpecifier))
    return undefined;
  const target = importTargetOf(
    walk.project,
    alias.getSourceFile(),
    declaration.moduleSpecifier.text,
  );
  return target.kind === "project" ? target.path : undefined;
}

function symbolOf(walk: Walk, id: ts.Identifier): ts.Symbol | undefined {
  const { checker } = walk.project;
  return ts.isShorthandPropertyAssignment(id.parent)
    ? checker.getShorthandAssignmentValueSymbol(id.parent)
    : checker.getSymbolAtLocation(id);
}

/** Adds what one declaration of a followed symbol brings in: its module (a namespace used as a value) or its statement. */
function takeDeclaration(
  walk: Walk,
  declaration: ts.Declaration | ts.SourceFile,
  asMember: boolean,
): void {
  if (!ts.isSourceFile(declaration)) {
    const statement = topLevelOf(declaration);
    if (statement !== undefined) add(walk, statement, "reference");
    return;
  }
  const path = walk.project.pathOf(declaration);
  if (path !== undefined && !asMember) addModule(walk, path);
}

/** An alias the checker cannot follow: its module, when it is the project's. */
function addAliasModule(walk: Walk, alias: ts.Node): void {
  const path = aliasModuleOf(walk, alias as ts.Declaration);
  if (path !== undefined) addModule(walk, path);
}

/** Follows one identifier to the declarations of the project it refers to. */
function follow(walk: Walk, id: ts.Identifier): void {
  const { checker } = walk.project;
  const symbol = symbolOf(walk, id);
  if (symbol === undefined) return;
  const isAlias = (symbol.flags & ts.SymbolFlags.Alias) !== 0;
  const declarations = (isAlias ? checker.getAliasedSymbol(symbol) : symbol).declarations ?? [];
  if (declarations.length === 0 && isAlias) addAliasModule(walk, symbol.declarations?.[0] ?? id);
  const asMember = ts.isPropertyAccessExpression(id.parent) && id.parent.expression === id;
  for (const declaration of declarations) takeDeclaration(walk, declaration, asMember);
}

function isDynamicImport(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

function followDynamic(walk: Walk, call: ts.CallExpression): void {
  const [argument] = call.arguments;
  if (argument === undefined || !ts.isStringLiteralLike(argument)) {
    walk.complete = false;
    return;
  }
  const target = importTargetOf(walk.project, call.getSourceFile(), argument.text);
  if (target.kind === "project") addModule(walk, target.path);
}

function visit(walk: Walk, node: ts.Node): void {
  if (ts.isIdentifier(node)) follow(walk, node);
  else if (isDynamicImport(node)) followDynamic(walk, node);
  ts.forEachChild(node, (child) => {
    visit(walk, child);
  });
}

const byPlace = (left: ClosureEntry, right: ClosureEntry): number =>
  left.file === right.file
    ? left.statement.getStart() - right.statement.getStart()
    : left.file < right.file
      ? -1
      : 1;

/** The closure of the top-level `statement` of a project file. */
export function closureOfStatement(
  project: SourceProject,
  statement: ts.Statement,
  options: ClosureOptions = {},
): Closure {
  const walk: Walk = { project, entries: new Map(), queue: [], complete: true, ...options };
  add(walk, statement, "root");
  for (const next of walk.queue)
    if (next === statement || walk.boundary?.(next) !== true) visit(walk, next);
  const entries = [...walk.entries.values()].sort(byPlace);
  const root = walk.entries.get(statement);
  if (root === undefined)
    throw new Error("closureOfStatement: the statement is not in the project");
  return {
    root,
    entries,
    files: [...new Set(entries.map((one) => one.file))],
    complete: walk.complete,
  };
}

/** The normalized text of a whole closure: every entry's place and normalized declaration. */
export const normalizedClosureText = (closure: Closure): string =>
  closure.entries
    .map((one) => `${one.file}#${one.name}\n${normalizedTextOf(one.statement)}`)
    .join("\n");

/** The top-level statement of `path` that declares `name` (a class, a function, a constant…); undefined for none. */
export function declarationNamed(
  project: SourceProject,
  path: string,
  name: string,
): ts.Statement | undefined {
  return project
    .sourceFile(path)
    ?.statements.find(
      (statement) =>
        !ts.isImportDeclaration(statement) && nameOf(statement).split(",").includes(name),
    );
}
