import ts from "typescript";
import { present } from "./present.js";

/** What only the type checker reads (decision 80 of #1453), as the normalized form (#997) leaves it out. */

type Typed = ts.Node & {
  type?: ts.Node;
  typeArguments?: ts.NodeArray<ts.Node>;
  typeParameters?: ts.NodeArray<ts.Node>;
};

/** Whether a syntax node is the node of a list of its parent: the lists of one parent do not overlap, and each starts where its node does. */
const isListOf = (list: ts.NodeArray<ts.Node> | undefined, node: ts.Node): boolean =>
  list?.pos === node.pos;

/** Whether `child` is the list of type arguments or type parameters of its parent. */
function isTypeList(child: ts.Node): boolean {
  const { typeArguments, typeParameters } = child.parent as Typed;
  return isListOf(typeArguments, child) || isListOf(typeParameters, child);
}

/** Whether `child` is the heritage list of a class that has nothing but `implements`. */
function isImplementsList(child: ts.Node): boolean {
  const { parent } = child;
  const clauses = ts.isClassLike(parent) ? parent.heritageClauses : undefined;
  return (
    isListOf(clauses, child) &&
    present(clauses).every((clause) => clause.token === ts.SyntaxKind.ImplementsKeyword)
  );
}

/** Statements and clauses that are types, wholly or by a `type` modifier. */
function isTypeDeclaration(child: ts.Node): boolean {
  switch (child.kind) {
    case ts.SyntaxKind.InterfaceDeclaration:
    case ts.SyntaxKind.TypeAliasDeclaration:
      return true;
    case ts.SyntaxKind.ImportDeclaration:
      return (
        (child as ts.ImportDeclaration).importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
      );
    case ts.SyntaxKind.ExportDeclaration:
    case ts.SyntaxKind.ImportSpecifier:
    case ts.SyntaxKind.ExportSpecifier:
      return (child as ts.ExportDeclaration | ts.ImportSpecifier).isTypeOnly;
    case ts.SyntaxKind.HeritageClause:
      return (child as ts.HeritageClause).token === ts.SyntaxKind.ImplementsKeyword;
  }
  return false;
}

/** Whether a `?` or `!` mark belongs to a declaration (`x?: T`, `x!: T`), not to an expression. */
const isDeclarationMark = (parent: ts.Node): boolean =>
  ts.isParameter(parent) ||
  ts.isPropertyDeclaration(parent) ||
  ts.isMethodDeclaration(parent) ||
  ts.isVariableDeclaration(parent);

/** The type itself, the list of type arguments or parameters, and the punctuation that goes with them. */
function isTypeSlot(child: ts.Node): boolean {
  const parent = child.parent as Typed;
  switch (child.kind) {
    case ts.SyntaxKind.SyntaxList:
      return isTypeList(child) || isImplementsList(child);
    case ts.SyntaxKind.LessThanToken:
    case ts.SyntaxKind.GreaterThanToken:
      return parent.typeArguments !== undefined || parent.typeParameters !== undefined;
    case ts.SyntaxKind.ColonToken:
      return parent.type !== undefined;
    case ts.SyntaxKind.QuestionToken:
    case ts.SyntaxKind.ExclamationToken:
      return isDeclarationMark(parent);
    default:
      return parent.type === child;
  }
}

/** Whether a node is type-only: types, the marks that go with them, `implements`, `import type`. */
export const isTypeOnly = (child: ts.Node): boolean =>
  isTypeDeclaration(child) || isTypeSlot(child);
