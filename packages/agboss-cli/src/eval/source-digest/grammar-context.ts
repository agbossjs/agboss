import ts from "typescript";
import type { SourceProject } from "../../analysis/source-project.js";

/** What every rule of the grammar asks of the project: its checker and which statements the walk does not enter. */
export interface Cx {
  readonly project: SourceProject;
  readonly opaque: (statement: ts.Statement) => string | undefined;
}

/** A rule: a reason for a node of its kind outside the subset, none for one inside, `null` for a node of another kind. */
export type Rule = (node: ts.Node, cx: Cx) => string | undefined | null;

/** Whether a declaration binds a value of the project's own at run time: in a module of the project, not ambient, not a type. */
export function bindsValue(project: SourceProject, declaration: ts.Declaration): boolean {
  const source = declaration.getSourceFile();
  if (project.pathOf(source) === undefined || !ts.isExternalModule(source)) return false;
  const ambient = ts.findAncestor(
    declaration,
    (one) =>
      ts.canHaveModifiers(one) &&
      (ts.getModifiers(one)?.some((mod) => mod.kind === ts.SyntaxKind.DeclareKeyword) ?? false),
  );
  return !(
    ambient !== undefined ||
    ts.isInterfaceDeclaration(declaration) ||
    ts.isTypeAliasDeclaration(declaration) ||
    (ts.isFunctionLike(declaration) && !("body" in declaration && declaration.body))
  );
}

/** Whether a declaration is part of a component the walk does not enter: its body is not in the digest. */
export function isOpaque(cx: Cx, declaration: ts.Declaration): boolean {
  const top = ts.findAncestor(
    declaration,
    (node) => !ts.isSourceFile(node) && ts.isSourceFile(node.parent),
  ) as ts.Statement | undefined;
  return top !== undefined && cx.opaque(top) !== undefined;
}

/** The built-ins whose pure methods a closure may call. */
const BUILT_IN_RECEIVERS: ReadonlySet<string> = new Set([
  "Array",
  "ReadonlyArray",
  "Map",
  "ReadonlyMap",
  "Set",
  "ReadonlySet",
  "RegExp",
  "String",
  "Number",
]);

/** Whether the checker proves a receiver is a built-in: a string, a number, an array, a Map, a Set, a RegExp — of the default library. */
export function isBuiltInReceiver(cx: Cx, expression: ts.Expression): boolean {
  const { checker, program } = cx.project;
  const type = checker.getNonNullableType(checker.getTypeAtLocation(expression));
  const parts = type.isUnion() ? type.types : [type];
  return parts.every((part) => {
    if ((part.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike)) !== 0) return true;
    const symbol = checker.getApparentType(part).getSymbol();
    return (
      symbol !== undefined &&
      BUILT_IN_RECEIVERS.has(symbol.name) &&
      (symbol.declarations ?? []).every((one) =>
        program.isSourceFileDefaultLibrary(one.getSourceFile()),
      )
    );
  });
}
