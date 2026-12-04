import ts from "typescript";
import { canonicalOrder } from "./closure-text.js";
import { aliasChainFiles, starPathFiles } from "./closure-barrels.js";
import {
  externalLine,
  externalLinesOf,
  isRequireCall,
  isSideEffectImport,
} from "./closure-imports.js";
import { isTopLevelCode, kindOf, nameOf, type EntryKind } from "./closure-entry.js";
import { importTargetOf } from "./module-graph.js";
import { normalizedTextOf } from "./normalize.js";
import type { SourceProject } from "./source-project.js";

/**
 * The closure of a symbol (#997, wave 1a; decision 50 of #1453): the top-level declaration it is,
 * and every top-level declaration of the project it refers to, transitively — a class, a function,
 * a constant, a type — resolved by the checker, through aliases and barrels. A reference the
 * checker cannot follow (an alias with no target), a namespace used as a value, or a dynamic
 * `import("./x.js")`, a `require("./x.js")` or a bare `import "./x.js"` falls back to the whole
 * module: its every top-level statement. A dynamic import or a `require` whose argument is not a
 * literal cannot be followed at all: the closure says so (`complete`).
 *
 * Every file that contributes an entry contributes its top-level code too — each statement that is
 * no declaration (`CFG.rate = 2;`, `A.prototype.run = …`, `register(A);`, an `if`, a loop): it runs
 * when the file loads, so it can change the behaviour of a declaration that is referenced, and
 * whether it refers to one by name is no test (`Object.assign(globalThis, …)`, a registry call).
 * All of it, not only what mentions an included symbol: the cost is that an unrelated top-level
 * statement of a file in the closure changes the text, which is the safe side for a digest.
 *
 * Third-party packages, Node built-ins and the framework are not followed — they are the project's
 * dependencies, not its source — but the module and the imported name of each is part of the
 * closure (`externals`): a different package, or a different function from it, is a different
 * behaviour. The component source digest (#1466) hashes the text; the manifests (#863, #1461) use
 * that digest.
 */

export type { EntryKind };

/** One top-level declaration of a closure; `via` says how it got in. */
export interface ClosureEntry {
  readonly file: string;
  /** The declared name; the names of a `const a, b` joined by a comma; `default` for `export default <expression>`. */
  readonly name: string;
  readonly kind: EntryKind;
  readonly via: "root" | "reference" | "module" | "toplevel";
  readonly statement: ts.Statement;
}

/** The closure of one declaration. */
export interface Closure {
  readonly root: ClosureEntry;
  /** Every entry, the root included, in the canonical order (decision 80 of #1453): declarations as the walk met them from the root, then top-level code file by file in source order. */
  readonly entries: readonly ClosureEntry[];
  /** The files the entries are in, sorted. */
  readonly files: readonly string[];
  /** False when a dynamic import with a computed argument was met: the closure may miss code. */
  readonly complete: boolean;
  /** What the closure's code takes from outside the project, sorted: `module#name` (`got#default`, `fs/promises#readFile`). */
  readonly externals: readonly string[];
}

/** The mutable state of one walk. */
interface Walk {
  readonly project: SourceProject;
  readonly entries: Map<ts.Statement, ClosureEntry>;
  readonly queue: ts.Statement[];
  readonly files: Set<string>;
  readonly externals: Set<string>;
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
  enterFile(walk, statement.getSourceFile(), file);
}

/** A file's first entry brings its top-level code and its bare imports in with it. */
function enterFile(walk: Walk, source: ts.SourceFile, file: string): void {
  if (walk.files.has(file)) return;
  walk.files.add(file);
  for (const statement of source.statements) {
    if (isTopLevelCode(statement)) add(walk, statement, "toplevel");
    else if (isSideEffectImport(statement) && ts.isStringLiteral(statement.moduleSpecifier))
      followModule(walk, source, statement.moduleSpecifier.text, "(side-effect)");
  }
}

/** A module named by a bare import, a dynamic import or a `require`: the project's, whole; another, as an external. */
function followModule(walk: Walk, from: ts.SourceFile, specifier: string, name: string): void {
  const target = importTargetOf(walk.project, from, specifier);
  if (target.kind === "project") addModule(walk, target.path);
  else {
    const line = externalLine(walk.project, from, specifier, name);
    if (line !== undefined) walk.externals.add(line);
  }
}

/**
 * A whole module: its declarations in the canonical order (by normalized text — no place in a file
 * is part of the text), then its top-level code in source order.
 */
const addModule = (walk: Walk, path: string): void => {
  const statements = walk.project.sourceFile(path)?.statements ?? [];
  const declarations = statements
    .filter((one) => !isTopLevelCode(one))
    .map((one) => [normalizedTextOf(one), one] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  for (const [, statement] of declarations) add(walk, statement, "module");
  for (const statement of statements.filter(isTopLevelCode)) add(walk, statement, "module");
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

/** The files a reference passes through on its way to its declaration contribute their top-level code. */
function enterBarrels(
  walk: Walk,
  symbol: ts.Symbol,
  declarations: readonly ts.Declaration[],
): void {
  const chain = aliasChainFiles(walk.project, symbol);
  const targets = new Set(declarations.map((one) => one.getSourceFile()));
  const [, imported] = chain;
  const stars = imported === undefined ? [] : starPathFiles(walk.project, imported, targets);
  for (const source of [...chain, ...stars]) {
    const path = walk.project.pathOf(source);
    if (path !== undefined) enterFile(walk, source, path);
  }
}

/** What an identifier's symbol names in the end: its declarations, following the aliases. */
function declarationsOf(
  walk: Walk,
  symbol: ts.Symbol,
  id: ts.Identifier,
): readonly ts.Declaration[] {
  const isAlias = (symbol.flags & ts.SymbolFlags.Alias) !== 0;
  const target = isAlias ? walk.project.checker.getAliasedSymbol(symbol) : symbol;
  const declarations = target.declarations ?? [];
  if (isAlias && declarations.length === 0) addAliasModule(walk, symbol.declarations?.[0] ?? id);
  return declarations;
}

/** Follows one identifier to the declarations of the project it refers to. */
function follow(walk: Walk, id: ts.Identifier): void {
  const symbol = symbolOf(walk, id);
  if (symbol === undefined) return;
  for (const line of externalLinesOf(walk.project, symbol)) walk.externals.add(line);
  const declarations = declarationsOf(walk, symbol, id);
  enterBarrels(walk, symbol, declarations);
  const asMember = ts.isPropertyAccessExpression(id.parent) && id.parent.expression === id;
  for (const declaration of declarations) takeDeclaration(walk, declaration, asMember);
}

function isDynamicImport(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

/** `import("…")` and `require("…")`: a literal names the module; anything else cannot be followed. */
function followModuleCall(walk: Walk, call: ts.CallExpression, name: string): void {
  const [argument] = call.arguments;
  if (argument === undefined || !ts.isStringLiteralLike(argument)) {
    walk.complete = false;
    return;
  }
  followModule(walk, call.getSourceFile(), argument.text, name);
}

function visit(walk: Walk, node: ts.Node): void {
  if (ts.isIdentifier(node)) follow(walk, node);
  else if (isDynamicImport(node)) followModuleCall(walk, node, "(import)");
  else if (isRequireCall(node)) followModuleCall(walk, node, "(require)");
  ts.forEachChild(node, (child) => {
    visit(walk, child);
  });
}

/** The closure of the top-level `statement` of a project file. */
export function closureOfStatement(
  project: SourceProject,
  statement: ts.Statement,
  options: ClosureOptions = {},
): Closure {
  const walk: Walk = {
    project,
    entries: new Map(),
    queue: [],
    files: new Set(),
    externals: new Set(),
    complete: true,
    ...options,
  };
  add(walk, statement, "root");
  for (const next of walk.queue)
    if (next === statement || walk.boundary?.(next) !== true) visit(walk, next);
  const entries = canonicalOrder([...walk.entries.values()], [...walk.files]);
  const root = walk.entries.get(statement);
  if (root === undefined)
    throw new Error("closureOfStatement: the statement is not in the project");
  return {
    root,
    entries,
    files: [...new Set(entries.map((one) => one.file))].sort(),
    complete: walk.complete,
    externals: [...walk.externals].sort(),
  };
}

export { declarationNamed } from "./closure-entry.js";
export { normalizedClosureText } from "./closure-text.js";
