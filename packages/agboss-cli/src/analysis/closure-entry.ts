import ts from "typescript";
import type { SourceProject } from "./source-project.js";

/** The kinds of top-level code a closure (#997) is made of, and what each statement is called. */

/** What a top-level declaration is. */
export type EntryKind =
  | "class"
  | "function"
  | "variable"
  | "enum"
  | "interface"
  | "type"
  | "namespace"
  /** Top-level code that is no declaration: an expression, an `if`, a loop… */
  | "statement"
  | "other";

/** What a statement can be and still not be code that runs when the file loads. */
const NOT_CODE: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.ImportDeclaration,
  ts.SyntaxKind.ImportEqualsDeclaration,
  ts.SyntaxKind.ExportDeclaration,
  ts.SyntaxKind.NamespaceExportDeclaration,
  ts.SyntaxKind.EmptyStatement,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.VariableStatement,
  ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.ModuleDeclaration,
]);

/** Top-level code that runs when the file loads and is no declaration, import or export list. */
export const isTopLevelCode = (statement: ts.Statement): boolean => !NOT_CODE.has(statement.kind);

export function kindOf(statement: ts.Statement): EntryKind {
  if (ts.isClassDeclaration(statement)) return "class";
  if (ts.isFunctionDeclaration(statement)) return "function";
  if (ts.isVariableStatement(statement)) return "variable";
  if (ts.isEnumDeclaration(statement)) return "enum";
  if (ts.isInterfaceDeclaration(statement)) return "interface";
  if (ts.isTypeAliasDeclaration(statement)) return "type";
  if (ts.isModuleDeclaration(statement)) return "namespace";
  return isTopLevelCode(statement) && !ts.isExportAssignment(statement) ? "statement" : "other";
}

export function nameOf(statement: ts.Statement): string {
  if (ts.isVariableStatement(statement))
    return statement.declarationList.declarations.map((one) => one.name.getText()).join(",");
  if (kindOf(statement) === "statement") return "(statement)";
  const named = statement as ts.Statement & { name?: ts.Node };
  return named.name?.getText() ?? "default";
}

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

/**
 * Whether a node is a type that is erased and runs nothing. `ExpressionWithTypeArguments` is a type only in a heritage clause
 * that is not a class's `extends`: anywhere else it is an instantiation expression (`Function<string>`), a value.
 */
export const isErasedTypeNode = (node: ts.Node): boolean =>
  ts.isTypeNode(node) &&
  !(
    ts.isExpressionWithTypeArguments(node) &&
    (!ts.isHeritageClause(node.parent) ||
      (node.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(node.parent.parent)))
  );
