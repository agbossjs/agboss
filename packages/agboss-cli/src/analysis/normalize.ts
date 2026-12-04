import ts from "typescript";
import { isTypeOnly } from "./normalize-types.js";

/**
 * The normalized form of a piece of source (#997, wave 1a; the grain decision 50 of #1453 fixes for
 * the component source digest of #1466, reused by #863 and #1461): the syntax tree as a token stream
 * — node kinds and token texts — without whitespace, comments or line breaks; string literals by
 * their value, so the quotes written do not matter; module specifiers with POSIX separators; and
 * without the optional punctuation prettier-style formatters add or remove (statement semicolons,
 * trailing commas, redundant parentheses); and without what only the type checker reads (decision 80
 * of #1453): `import type`, interfaces, type aliases, annotations, `as`, `satisfies`, `x!`, type
 * arguments and parameters, `implements`. Enums, `const enum` values and decorators are code and stay. Two
 * sources that differ only in trivia normalize to the same text. Hashing it is the consumer's.
 */

/** Kind names by value, without the range markers (`FirstStatement`, `LastToken`…) that alias a real kind. */
const KIND_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(ts.SyntaxKind)
    .filter(([name, value]) => typeof value === "number" && !/^(First|Last)[A-Z]/.test(name))
    .map(([name, value]) => [value as number, name] as const)
    .reverse(),
);

const kindOf = (node: ts.Node): string => KIND_NAMES.get(node.kind) ?? String(node.kind);

const isJsDoc = (node: ts.Node): boolean =>
  node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode;

const isSpecifier = (node: ts.Node): boolean =>
  ts.isStringLiteral(node) &&
  (ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent));

/** The text of a leaf token as the normalized form keeps it. */
function leafText(node: ts.Node, file: ts.SourceFile): string {
  if (isSpecifier(node))
    return JSON.stringify((node as ts.StringLiteral).text.split("\\").join("/"));
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    return JSON.stringify(node.text);
  return node.getText(file);
}

/** Nodes whose `;` or `,` after the member is a separator the grammar lets either one write. */
const MEMBER_SEPARATED: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.CallSignature,
  ts.SyntaxKind.ConstructSignature,
  ts.SyntaxKind.IndexSignature,
]);

/** Where an empty statement (`;`) means nothing: a list of statements, not the body of an `if` or a loop. */
const STATEMENT_LISTS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.SourceFile,
  ts.SyntaxKind.Block,
  ts.SyntaxKind.ModuleBlock,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.DefaultClause,
]);

/**
 * Whether a node is left out of the normalized form — optional formatting, or type-only:
 * - a `;` that ends a statement or a member (kept in `for (;;)`, and as an empty statement, which
 *   is code where it is the body of an `if` or a loop); a stray `;` between statements, a class
 *   element `;`; a `,` between the members of a type;
 * - the parentheses around the parameters of an arrow function — always there but for `x => x`.
 * Where leaving one out could change what the code means, the tree differs without it (`a\n(b)` is
 * a call; `return\nx` returns nothing) and so does the text.
 */
function isOptional(child: ts.Node): boolean {
  const { parent } = child;
  switch (child.kind) {
    case ts.SyntaxKind.SemicolonToken:
      return parent.kind !== ts.SyntaxKind.ForStatement && !ts.isEmptyStatement(parent);
    case ts.SyntaxKind.CommaToken:
      return MEMBER_SEPARATED.has(parent.kind);
    case ts.SyntaxKind.SemicolonClassElement:
      return true;
    case ts.SyntaxKind.EmptyStatement:
      return STATEMENT_LISTS.has(parent.kind);
    case ts.SyntaxKind.OpenParenToken:
    case ts.SyntaxKind.CloseParenToken:
      return ts.isArrowFunction(parent);
    default:
      return false;
  }
}

const stripTypes = (node: ts.Expression): ts.Expression =>
  isTypeCast(node) ? stripTypes(node.expression) : node;

const CHAIN_PARENTS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.PropertyAccessExpression,
  ts.SyntaxKind.ElementAccessExpression,
  ts.SyntaxKind.CallExpression,
  ts.SyntaxKind.NonNullExpression,
  ts.SyntaxKind.TaggedTemplateExpression,
]);

/** The node a pair of parentheses stands for, or undefined where they change the code. */
function ungrouped(node: ts.ParenthesizedExpression): ts.Node | undefined {
  // `(a?.b).c` and `(a?.b)()` do not short-circuit; `a?.b.c` and `a?.b()` do: same tree, other code.
  const endsChain =
    CHAIN_PARENTS.has(node.parent.kind) &&
    (stripTypes(node.expression).flags & ts.NodeFlags.OptionalChain) !== 0;
  return endsChain ? undefined : node.expression;
}

const isTypeCast = (
  node: ts.Node,
): node is ts.AsExpression | ts.SatisfiesExpression | ts.TypeAssertion | ts.NonNullExpression =>
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isTypeAssertionExpression(node) ||
  ts.isNonNullExpression(node);

/** The node that stands for this one: parentheses only group (the tree shows the grouping), `as`, `satisfies`, `<T>x` and `x!` only tell the checker. */
function unwrapped(node: ts.Node): ts.Node | undefined {
  if (ts.isParenthesizedTypeNode(node)) return node.type;
  if (isTypeCast(node)) return node.expression;
  return ts.isParenthesizedExpression(node) ? ungrouped(node) : undefined;
}

function emit(node: ts.Node, file: ts.SourceFile, out: string[]): void {
  if (isJsDoc(node)) return;
  const inner = unwrapped(node);
  if (inner !== undefined) {
    emit(inner, file, out);
    return;
  }
  const children = node
    .getChildren(file)
    .filter((child) => !isJsDoc(child) && !isOptional(child) && !isTypeOnly(child));
  if (node.kind === ts.SyntaxKind.SyntaxList) {
    // a list is its items: the commas between them are the grammar's, the one after the last is style
    out.push("(SyntaxList");
    children
      .filter((child) => child.kind !== ts.SyntaxKind.CommaToken)
      .forEach((child, index) => {
        if (index > 0) out.push(",");
        emit(child, file, out);
      });
    out.push(")");
  } else if (children.length === 0) out.push(leafText(node, file));
  else {
    out.push(`(${kindOf(node)}`);
    for (const child of children) emit(child, file, out);
    out.push(")");
  }
}

/** The text of every node asked for, by node: a statement is normalized once however many closures hold it. */
const NORMALIZED = new WeakMap<ts.Node, string>();

/** The normalized text of a node: tokens joined by single spaces. */
export function normalizedTextOf(node: ts.Node): string {
  const known = NORMALIZED.get(node);
  // Stryker disable next-line ConditionalExpression: a cache hit returns what the computation below it returns
  if (known !== undefined) return known;
  const out: string[] = [];
  emit(node, node.getSourceFile(), out);
  const text = out.join(" ");
  // Stryker disable next-line CallExpression: storing the result is the cache; without it the next call computes the same text again
  NORMALIZED.set(node, text);
  return text;
}
