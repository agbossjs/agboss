import ts from "typescript";
import type { SourceProject } from "./source-project.js";

/**
 * The ambient names a piece of code uses (#997, wave 1a): identifiers it reads that no import and no
 * declaration of the project gives it — `fetch`, `process`, `setTimeout`, `Map` — found by the
 * checker, not by spelling, so a local `fetch` or an imported one is not reported. The effect check
 * (#1459: `fetch`, `process.env`, `process.stderr`…) and the statelessness check (#1460) pick the
 * names they care about from the report; this module decides nothing.
 */

/** Where the name is declared. */
export type AmbientOrigin = "lib" | "types" | "unresolved";

/** One use of an ambient name. */
export interface AmbientUse {
  readonly name: string;
  /** The property chain written from the name: `process.env.TOKEN`; the bare name when it is not accessed. */
  readonly chain: string;
  readonly origin: AmbientOrigin;
  readonly node: ts.Identifier;
}

const NOT_AMBIENT: ReadonlySet<string> = new Set(["undefined", "arguments"]);

/** The chain `a.b.c` written from `id`, as far as it is plain property names. */
function chainOf(id: ts.Identifier): string {
  const parts = [id.text];
  let current: ts.Node = id;
  while (
    ts.isPropertyAccessExpression(current.parent) &&
    current.parent.expression === current &&
    ts.isIdentifier(current.parent.name)
  ) {
    parts.push(current.parent.name.text);
    current = current.parent;
  }
  return parts.join(".");
}

/** An identifier in a position that reads a value: not a property name, a label or a type. */
function readsValue(id: ts.Identifier): boolean {
  const { parent } = id;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === id;
  if (
    ts.isPropertyAssignment(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isMethodDeclaration(parent)
  )
    return parent.name !== id;
  if (ts.isBindingElement(parent)) return parent.propertyName !== id;
  return !(
    ts.isQualifiedName(parent) ||
    ts.isLabeledStatement(parent) ||
    ts.isBreakOrContinueStatement(parent) ||
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent)
  );
}

function originOf(
  project: SourceProject,
  symbol: ts.Symbol | undefined,
): AmbientOrigin | undefined {
  const declarations = symbol?.declarations ?? [];
  if (symbol !== undefined && declarations.length === 0)
    return NOT_AMBIENT.has(symbol.name) ? undefined : "unresolved";
  if (symbol === undefined) return "unresolved";
  if (symbol.flags & ts.SymbolFlags.Alias) return undefined;
  const files = declarations.map((one) => one.getSourceFile());
  if (files.some((file) => project.pathOf(file) !== undefined || !file.isDeclarationFile))
    return undefined;
  return files.some((file) => project.program.isSourceFileDefaultLibrary(file)) ? "lib" : "types";
}

function collect(project: SourceProject, node: ts.Node, found: AmbientUse[]): void {
  if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
  if (ts.isIdentifier(node) && readsValue(node)) {
    const origin = originOf(project, project.checker.getSymbolAtLocation(node));
    if (origin !== undefined) found.push({ name: node.text, chain: chainOf(node), origin, node });
  }
  ts.forEachChild(node, (child) => {
    collect(project, child, found);
  });
}

/** The ambient names `node` uses (a statement, a class, a whole file), in the order written. */
export function ambientUsesOf(project: SourceProject, node: ts.Node): readonly AmbientUse[] {
  const found: AmbientUse[] = [];
  collect(project, node, found);
  return found;
}
