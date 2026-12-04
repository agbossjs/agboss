import { dirname, relative } from "node:path";
import { SurfaceError } from "@agboss/core/internal";
import ts from "typescript";
import { Refused, moduleOk, refuse } from "./runner-config-modules.js";

/**
 * What a runner config may contain (#1466): an allowlist, fail closed. A vitest or vite config runs when the
 * runner starts, with the rights of whoever runs it; reading its text can tell what it loads only if its text
 * can say very little. It may hold import and export declarations with literal specifiers (a relative file, a bare
 * package, `node:path`, `node:url`), literals, `const` declarations of those, calls of imported functions
 * (`defineConfig`, a plugin factory), and property access by name. Everything else is refused, naming the
 * construct: no function, no `new`, no computed or concatenated value, no `process`, `globalThis`, `require`,
 * `import()`, no element access that is not a literal key of an object the file declares.
 */

/** Names that lead to `Function` or to a prototype: never, by `.name` or `["name"]`. */
const DANGEROUS_KEYS: ReadonlySet<string> = new Set(["constructor", "__proto__", "prototype"]);

/** What a validated config offers the closure: the relative modules it imports and the literal text it holds. */
export interface ConfigReads {
  readonly imports: readonly string[];
  readonly strings: readonly string[];
}

const kindOf = (node: ts.Node): string =>
  `\`${node.getText().slice(0, 40).split("\n")[0] ?? ""}\` (${ts.SyntaxKind[node.kind]})`;

/** The names a file binds, and which of them lead to imported code, to a builtin, to an object the file declares. */
interface Scope {
  readonly imported: Set<string>;
  readonly builtin: Set<string>;
  readonly local: Set<string>;
  readonly objects: Set<string>;
  readonly strings: string[];
}

const literalKey = (node: ts.Node): string | undefined =>
  ts.isStringLiteralLike(node) ? node.text : undefined;

/** A name an expression may use: bound by an import (not a builtin) or by a const of this file, or `undefined`. */
function identifierOk(node: ts.Identifier, scope: Scope): void {
  if (node.text === "undefined" || scope.imported.has(node.text) || scope.local.has(node.text))
    return;
  if (scope.builtin.has(node.text))
    refuse(`${kindOf(node)}, a builtin module's binding used in an expression`);
  refuse(`${kindOf(node)}, a name this file neither imports nor declares`);
}

/** Whether an expression is rooted at imported code: `x`, `x.y`, `x(…)`, `x.y(…)` with `x` imported or derived from it. */
function importRooted(node: ts.Expression, scope: Scope): boolean {
  if (ts.isIdentifier(node)) return scope.imported.has(node.text);
  if (ts.isPropertyAccessExpression(node) || ts.isCallExpression(node))
    return importRooted(node.expression, scope);
  return false;
}

function objectOk(node: ts.ObjectLiteralExpression, scope: Scope): void {
  for (const property of node.properties) {
    if (ts.isSpreadAssignment(property)) expressionOk(property.expression, scope);
    else if (ts.isShorthandPropertyAssignment(property)) identifierOk(property.name, scope);
    else if (ts.isPropertyAssignment(property)) {
      if (
        ts.isComputedPropertyName(property.name) &&
        literalKey(property.name.expression) === undefined
      )
        refuse(`${kindOf(property.name)}, a computed property name`);
      expressionOk(property.initializer, scope);
    } else refuse(`${kindOf(property)}, a method or an accessor`);
  }
}

function accessOk(
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  scope: Scope,
): void {
  if (ts.isPropertyAccessExpression(node)) {
    if (DANGEROUS_KEYS.has(node.name.text))
      refuse(`${kindOf(node)}, the way to \`Function\` or a prototype`);
    if (node.questionDotToken !== undefined) refuse(`${kindOf(node)}, an optional chain`);
    expressionOk(node.expression, scope);
    return;
  }
  const key = literalKey(node.argumentExpression);
  const base = node.expression;
  if (key === undefined || !ts.isIdentifier(base) || !scope.objects.has(base.text))
    refuse(
      `${kindOf(node)}, an element access that is not a literal key of an object this file declares`,
    );
  if (DANGEROUS_KEYS.has(key ?? ""))
    refuse(`${kindOf(node)}, the way to \`Function\` or a prototype`);
}

function callOk(node: ts.CallExpression, scope: Scope): void {
  if (node.questionDotToken !== undefined || !importRooted(node.expression, scope))
    refuse(`${kindOf(node)}, a call of something that is not an imported function`);
  expressionOk(node.expression, scope);
  for (const argument of node.arguments) expressionOk(argument, scope);
}

const isLiteral = (node: ts.Expression): boolean =>
  ts.isNumericLiteral(node) ||
  ts.isRegularExpressionLiteral(node) ||
  (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)) ||
  [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(
    node.kind,
  );

const isWrapper = (
  node: ts.Expression,
): node is
  ts.ParenthesizedExpression | ts.AsExpression | ts.SatisfiesExpression | ts.NonNullExpression =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node);

function arrayOk(node: ts.ArrayLiteralExpression, scope: Scope): void {
  for (const element of node.elements)
    expressionOk(ts.isSpreadElement(element) ? element.expression : element, scope);
}

/** Whether `node` is an expression the allowlist admits; throws `Refused` naming what it is not. */
function expressionOk(node: ts.Expression, scope: Scope): void {
  if (ts.isStringLiteralLike(node)) scope.strings.push(node.text);
  else if (isLiteral(node)) return;
  else if (ts.isIdentifier(node)) identifierOk(node, scope);
  else if (isWrapper(node)) expressionOk(node.expression, scope);
  else if (ts.isObjectLiteralExpression(node)) objectOk(node, scope);
  else if (ts.isArrayLiteralExpression(node)) arrayOk(node, scope);
  else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
    accessOk(node, scope);
  else if (ts.isCallExpression(node)) callOk(node, scope);
  else refuse(kindOf(node));
}

function variableOk(statement: ts.VariableStatement, scope: Scope): void {
  if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0)
    refuse(`${kindOf(statement)}, a declaration that is not \`const\``);
  for (const declaration of statement.declarationList.declarations) {
    const { name, initializer } = declaration;
    if (!ts.isIdentifier(name) || initializer === undefined)
      refuse(`${kindOf(declaration)}, a declaration with no plain name and value`);
    else {
      expressionOk(initializer, scope);
      scope.local.add(name.text);
      if (ts.isObjectLiteralExpression(initializer)) scope.objects.add(name.text);
      if (importRooted(initializer, scope)) scope.imported.add(name.text);
    }
  }
}

function statementOk(statement: ts.Statement, scope: Scope, imports: string[]): void {
  if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))
    moduleOk(statement, scope, imports);
  else if (ts.isVariableStatement(statement)) variableOk(statement, scope);
  else if (ts.isExportAssignment(statement) && statement.isExportEquals !== true)
    expressionOk(statement.expression, scope);
  else if (
    !ts.isTypeAliasDeclaration(statement) &&
    !ts.isInterfaceDeclaration(statement) &&
    !ts.isEmptyStatement(statement)
  )
    refuse(kindOf(statement));
}

/**
 * Refuses a config that holds anything the allowlist does not name; returns the relative modules it imports and
 * every string it holds (the closure looks for the files among them: `setupFiles: ["setup.ts"]`).
 */
export function refuseUnallowed(file: string, text: string): ConfigReads {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const scope: Scope = {
    imported: new Set(),
    builtin: new Set(),
    local: new Set(),
    objects: new Set(),
    strings: [],
  };
  const imports: string[] = [];
  try {
    for (const statement of source.statements) statementOk(statement, scope, imports);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    throw new SurfaceError({
      path: "runner-config",
      reason: `${relative(dirname(file), file)}: ${error.message} is not allowed in a runner config: the policy surface cannot follow it, it follows only literals, imports and calls of imported functions`,
    });
  }
  return { imports, strings: scope.strings };
}
