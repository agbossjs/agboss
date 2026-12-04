import ts from "typescript";
import { isErasedTypeNode } from "../../analysis/closure-entry.js";
import type { SourceProject } from "../../analysis/source-project.js";
import type { Cx, Rule } from "./grammar-context.js";
import {
  decoratorRule,
  exportRule,
  functionRule,
  heritageRule,
  keyedRule,
  plainDeclarationRule,
  metadataRule,
  variableRule,
} from "./grammar-declarations.js";
import {
  callRule,
  elementAccessRule,
  newRule,
  operatorRule,
  propertyAccessRule,
  selfRule,
} from "./grammar-expressions.js";
import { identifierRule } from "./grammar-identifier.js";
import { PLAIN, TOKENS } from "./grammar-kinds.js";

/**
 * The declarative subset (#1467, Decision 125): the grammar every node of a sourced closure is held to. The gate of a pull request
 * vouches for an item only when the whole code behind it is written in it; a node outside it makes the closure incomplete, and
 * the item is deferred to the protected gate, where a person has reviewed the code. There is no list of what is forbidden: a kind of
 * node that is not listed is outside, whatever it is.
 *
 * The subset is data and the plain functions that build it: literals, object and array literals with written keys, own functions
 * (arrows and declarations, `const` and `let`, `if`, `return`, `throw`) whose bodies are made of the same, classes with methods,
 * references to own declarations, parameters and a handful of globals, property reads by name, operators that assign nothing, calls
 * to own functions, to the framework's builders and to pure methods of the built-ins. Types are erased and are not read.
 */

/** The rules, each for the kinds it knows; a kind no rule knows is listed (`PLAIN`, `TOKENS`) or outside. */
const RULES: readonly Rule[] = [
  identifierRule,
  propertyAccessRule,
  callRule,
  newRule,
  elementAccessRule,
  operatorRule,
  selfRule,
  metadataRule,
  variableRule,
  functionRule,
  heritageRule,
  exportRule,
  plainDeclarationRule,
  decoratorRule,
  keyedRule,
];

/** A node that is erased when the code runs: a type, an interface, a type parameter. */
const isErased = (node: ts.Node): boolean =>
  isErasedTypeNode(node) ||
  ts.isInterfaceDeclaration(node) ||
  ts.isTypeAliasDeclaration(node) ||
  ts.isTypeParameterDeclaration(node);

/** A token that is the operator of its binary expression: the parent's rule has told it. */
const isOperator = (node: ts.Node): boolean =>
  ts.isBinaryExpression(node.parent) && node.parent.operatorToken === node;

/** Whether a node of a kind no rule knows is listed. */
const isListed = (node: ts.Node): boolean =>
  PLAIN.has(node.kind) || TOKENS.has(node.kind) || isOperator(node);

/** The reason of a node, not of what is inside it. */
function reasonOf(node: ts.Node, cx: Cx): string | undefined {
  for (const rule of RULES) {
    const told = rule(node, cx);
    if (told !== null) return told;
  }
  return isListed(node) ? undefined : "a kind of syntax outside the declarative subset";
}

/** The grammar, as a function of a node: why the node is outside it, or nothing. */
export function vouchOf(
  project: SourceProject,
  opaque: Cx["opaque"],
): (node: ts.Node) => string | undefined {
  const cx: Cx = { project, opaque };
  const memo = new WeakMap<ts.Node, string | null>();
  const told = (node: ts.Node): string | undefined => {
    if (ts.findAncestor(node, isErased) !== undefined) return undefined;
    const known = memo.get(node);
    if (known !== undefined) return known ?? undefined;
    const reason = reasonOf(node, cx);
    memo.set(node, reason ?? null);
    return reason;
  };
  return (node) => {
    const reason = told(node);
    if (reason === undefined) return undefined;
    const { line, character } = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
    const path = project.pathOf(node.getSourceFile()) ?? "?";
    return `${ts.SyntaxKind[node.kind]} at ${path}:${String(line + 1)}:${String(character + 1)}: ${reason}`;
  };
}
