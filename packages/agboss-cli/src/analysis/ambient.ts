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

/** The property names written after `node`, as far as they are plain names: `.env.TOKEN` of `process.env.TOKEN`. */
function propertiesAfter(node: ts.Node): string[] {
  const { parent } = node;
  // `node` is the object of its parent when it is the name read: a name is never asked for its chain
  return ts.isPropertyAccessExpression(parent) && ts.isIdentifier(parent.name)
    ? [parent.name.text, ...propertiesAfter(parent)]
    : [];
}

/** The chain `a.b.c` written from `id`, as far as it is plain property names. */
const chainOf = (id: ts.Identifier): string => [id.text, ...propertiesAfter(id)].join(".");

/** An identifier in a position that reads a value: not a property name, a label or a type. */
function readsValue(id: ts.Identifier): boolean {
  const { parent } = id;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === id;
  // the name of a property or a method of the project is its own symbol: no ambient name whatever the checker says of it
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
  if (symbol === undefined) return "unresolved";
  const declarations = symbol.declarations ?? [];
  // a name the language itself gives (`undefined`, `arguments`) has no declaration, and is no ambient name
  if (declarations.length === 0) return NOT_AMBIENT.has(symbol.name) ? undefined : "unresolved";
  const files = declarations.map((one) => one.getSourceFile());
  // a name the project declares too (an import, a `declare global` of its own) is the project's
  if (files.some((file) => project.pathOf(file) !== undefined)) return undefined;
  return files.some((file) => project.program.isSourceFileDefaultLibrary(file)) ? "lib" : "types";
}

/** The symbol a name stands for: the value of a shorthand property (`{ fetch }`), not the property it makes. */
const symbolOf = (project: SourceProject, id: ts.Identifier): ts.Symbol | undefined =>
  ts.isShorthandPropertyAssignment(id.parent)
    ? project.checker.getShorthandAssignmentValueSymbol(id.parent)
    : project.checker.getSymbolAtLocation(id);

function collect(project: SourceProject, node: ts.Node, found: AmbientUse[]): void {
  if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
  if (ts.isIdentifier(node) && readsValue(node)) {
    const origin = originOf(project, symbolOf(project, node));
    if (origin !== undefined) found.push({ name: node.text, chain: chainOf(node), origin, node });
  }
  ts.forEachChild(node, (child) => {
    collect(project, child, found);
  });
}

const AMBIENT_USES = new WeakMap<SourceProject, Map<ts.Node, readonly AmbientUse[]>>();

/** The ambient names `node` uses (a statement, a class, a whole file), in the order written. */
export function ambientUsesOf(project: SourceProject, node: ts.Node): readonly AmbientUse[] {
  let byNode = AMBIENT_USES.get(project);
  if (byNode === undefined) {
    byNode = new Map();
    AMBIENT_USES.set(project, byNode);
  }
  const cached = byNode.get(node);
  if (cached !== undefined) return cached;
  const found: AmbientUse[] = [];
  collect(project, node, found);
  byNode.set(node, found);
  return found;
}
