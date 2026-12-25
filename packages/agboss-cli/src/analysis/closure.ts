import ts from "typescript";
import { aliasChainFiles, starPathFiles } from "./closure-barrels.js";
import { aliasDeclarationOf, externalLinesOf, isRequireCall } from "./closure-imports.js";
import { isErasedTypeNode, type EntryKind } from "./closure-entry.js";
import type { ClosureOptions, Closure, NodesClosure } from "./closure-types.js";
import {
  add,
  addModule,
  enterFile,
  followModule,
  isPlainOptions,
  plainClosureOf,
  refuse,
  resultOf,
  savePlainClosure,
  visitWithCache,
  walkOf,
  type Walk,
} from "./closure-walk.js";
import { importTargetOf } from "./module-graph.js";
import { present } from "./present.js";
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
export type { Closure, ClosureEntry, ClosureOptions, NodesClosure } from "./closure-types.js";

/** The top-level statement a declaration is part of. */
const topLevelOf = (node: ts.Node): ts.Statement =>
  ts.findAncestor(
    node,
    (one) => !ts.isSourceFile(one) && ts.isSourceFile(one.parent),
  ) as ts.Statement;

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
    // a declaration that is no file is in a top-level statement of one
    if (!isWithinRoots(walk, declaration)) {
      const statement = topLevelOf(declaration);
      walk.record?.push({ kind: "statement", statement });
      add(walk, statement, "reference");
    }
    return;
  }
  const path = walk.project.pathOf(declaration);
  if (path !== undefined && !asMember) {
    walk.record?.push({ kind: "module", path });
    addModule(walk, path);
  }
}

/** Whether a declaration lies inside one of the nodes the walk started from (a property of the object literal it reads). */
const isWithinRoots = (walk: Walk, declaration: ts.Declaration): boolean =>
  walk.roots.some(
    (root) =>
      root.getSourceFile() === declaration.getSourceFile() &&
      declaration.pos >= root.pos &&
      declaration.end <= root.end,
  );

/** An alias the checker cannot follow: its module, when it is the project's. */
function addAliasModule(walk: Walk, alias: ts.Node): void {
  const declaration = ts.findAncestor(alias, ts.isImportDeclaration);
  if (declaration === undefined || !ts.isStringLiteral(declaration.moduleSpecifier)) return;
  const target = importTargetOf(
    walk.project,
    alias.getSourceFile(),
    declaration.moduleSpecifier.text,
  );
  if (target.kind === "project") {
    walk.record?.push({ kind: "module", path: target.path });
    addModule(walk, target.path);
  }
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
  // the file of a declaration is entered where the declaration is added, and where it is a component the walk does not enter
  // (opaque) the path to it brings in none of its code; a module (a namespace used as a value) is no declaration of its own file
  const declaredIn = new Set(
    declarations.filter((one) => !ts.isSourceFile(one)).map((one) => one.getSourceFile()),
  );
  for (const source of [...chain, ...stars]) {
    // a file of a package a chain of aliases passes through is no file of the project
    const path = walk.project.pathOf(source);
    if (path !== undefined && !declaredIn.has(source)) {
      walk.record?.push({ kind: "barrel", source, path });
      enterFile(walk, source, path);
    }
  }
}

/** What an identifier's symbol names in the end: its declarations, following the aliases. */
function declarationsOf(walk: Walk, symbol: ts.Symbol): readonly ts.Declaration[] {
  const isAlias = (symbol.flags & ts.SymbolFlags.Alias) !== 0;
  const target = isAlias ? walk.project.checker.getAliasedSymbol(symbol) : symbol;
  const declarations = target.declarations ?? [];
  if (isAlias && declarations.length === 0) addAliasModule(walk, aliasDeclarationOf(symbol));
  return declarations;
}

/** Follows one identifier to the declarations of the project it refers to. */
function follow(walk: Walk, id: ts.Identifier): void {
  const symbol = symbolOf(walk, id);
  if (symbol === undefined) return;
  // under a grammar a type is erased: what it names is no module the code takes anything from
  const isErasedUse =
    walk.vouch !== undefined && ts.findAncestor(id, isErasedTypeNode) !== undefined;
  if (!isErasedUse)
    for (const line of externalLinesOf(walk.project, symbol)) {
      walk.record?.push({ kind: "external", line });
      walk.externals.add(line);
    }
  const declarations = declarationsOf(walk, symbol);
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
    const reason = `${present(walk.project.pathOf(call.getSourceFile()))}: a dynamic import or require with a computed argument: it may miss code`;
    walk.record?.push({ kind: "refuse", reason });
    refuse(walk, reason);
    return;
  }
  const source = call.getSourceFile();
  walk.record?.push({ kind: "moduleCall", source, specifier: argument.text, name });
  followModule(walk, source, argument.text, name);
}

function visit(walk: Walk, node: ts.Node): void {
  const concern = walk.vouch?.(node);
  if (concern !== undefined) refuse(walk, concern);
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
  const plain = isPlainOptions(options);
  const cached = plain ? plainClosureOf(project, statement) : undefined;
  if (cached !== undefined) return cached;
  const walk = walkOf(project, options);
  add(walk, statement, "root");
  for (const next of walk.queue)
    if (next === statement || walk.boundary?.(next) !== true) visitWithCache(walk, next, visit);
  const root = walk.entries.get(statement);
  if (root === undefined)
    throw new Error("closureOfStatement: the statement is not in the project");
  const closure = { root, ...resultOf(walk) };
  if (plain) savePlainClosure(project, statement, closure);
  return closure;
}

/**
 * The closure of nodes that sit inside a top-level statement (a case of a suite's array, a property of a decorator's options): what
 * they refer to, transitively, as `closureOfStatement` follows it. The file of each node contributes its top-level code — it runs
 * when the file loads, whether or not it names the node — but the statement the node is in is not an entry: only the node is the
 * root. A node of a file that is not the project's is refused.
 */
export function closureOfNodes(
  project: SourceProject,
  nodes: readonly ts.Node[],
  options: ClosureOptions = {},
): NodesClosure {
  const walk = walkOf(project, options);
  walk.roots = nodes;
  for (const node of nodes) {
    const source = node.getSourceFile();
    const file = project.pathOf(source);
    if (file === undefined) throw new Error("closureOfNodes: the node is not in the project");
    enterFile(walk, source, file);
    visit(walk, node);
  }
  for (const next of walk.queue) if (walk.boundary?.(next) !== true) visit(walk, next);
  return resultOf(walk);
}

export { declarationNamed } from "./closure-entry.js";
export { normalizedClosureText } from "./closure-text.js";
