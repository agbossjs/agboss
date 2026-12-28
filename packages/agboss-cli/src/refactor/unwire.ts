import ts from "typescript";
import type { Edit } from "./edits.js";

/**
 * Takes a component's class out of the code that wires it (#1625), as edits of the text of one file:
 *  - an element `X` of an array of a framework decorator's options (`@Application({ workflows: [X] })`,
 *    `@Agent({ tools: [X] })`, `rag`, `judges`, `guardrails`, `piiPolicies`, `toolInterceptors`, ...);
 *  - a side branch of a flow, `.onRoute(toAgent(X)...)`, which is a whole call of the chain and nothing else;
 * then its import, when nothing else in the file uses the name. Anything else that names the class (a branch in
 * the middle of a chain, a reference in a test) is left for the compiler's check to refuse: there the right
 * edit is a human's.
 */

const isDecoratorOption = (node: ts.Node): boolean => {
  for (let at: ts.Node = node.parent; !ts.isSourceFile(at); at = at.parent)
    if (ts.isDecorator(at)) return true;
  return false;
};

/** The head of `toAgent(X).toFinish(F)…`: the `toXxx(X)` call whose argument is the identifier `X`. */
function headTargets(expression: ts.Expression, name: string): boolean {
  if (!ts.isCallExpression(expression)) return false;
  const callee = expression.expression;
  if (ts.isIdentifier(callee))
    return (
      /^to[A-Z]/u.test(callee.text) &&
      expression.arguments.some((one) => ts.isIdentifier(one) && one.text === name)
    );
  return ts.isPropertyAccessExpression(callee) && headTargets(callee.expression, name);
}

/** The span of an array element to cut, with the comma that separates it from a neighbour (or the trailing comma it has). */
function elementSpan(
  array: ts.ArrayLiteralExpression,
  element: ts.Expression,
  index: number,
  text: string,
): [number, number] {
  const next = array.elements[index + 1];
  if (next !== undefined) return [element.getStart(), next.getStart()];
  const previous = array.elements[index - 1];
  if (previous !== undefined) return [previous.getEnd(), element.getEnd()];
  // the only element: its own trailing comma goes with it, one that follows the array does not
  const comma = text.slice(element.getEnd(), array.getEnd() - 1).indexOf(",");
  return [element.getStart(), element.getEnd() + Math.max(comma + 1, 0)];
}

/** The edits of `text` (the file at `file`) that unwire the class `name`. */
export function unwireEdits(file: string, text: string, name: string): readonly Edit[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const edits: Edit[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isArrayLiteralExpression(node) && isDecoratorOption(node)) {
      node.elements.forEach((element, index) => {
        if (!ts.isIdentifier(element) || element.text !== name) return;
        const [start, end] = elementSpan(node, element, index, text);
        edits.push({ file, start, end, text: "" });
      });
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "onRoute" &&
      node.arguments[0] !== undefined &&
      headTargets(node.arguments[0], name)
    )
      edits.push({
        file,
        start: node.expression.expression.getEnd(),
        end: node.getEnd(),
        text: "",
      });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return edits;
}

/** Whether `name` is written anywhere in the file but in its imports. */
function isMentioned(source: ts.SourceFile, name: string): boolean {
  let found = false;
  const scan = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node) && node.text === name) found = true;
    ts.forEachChild(node, scan);
  };
  scan(source);
  return found;
}

/** The span of a named import to cut inside its braces: the name and one comma beside it. */
function nameSpanOf(
  elements: readonly ts.ImportSpecifier[],
  element: ts.ImportSpecifier,
  index: number,
): readonly [number, number] {
  const next = elements[index + 1];
  if (next !== undefined) return [element.getStart(), next.getStart()];
  // Stryker disable next-line OptionalChaining: only reached with elements.length > 1 and no next element, so index - 1 >= 0
  return [elements[index - 1]?.getEnd() ?? element.getStart(), element.getEnd()];
}

/** The span of the import of `name` to cut: the whole declaration when it is the only name, else the name and its comma. */
function importSpanOf(
  text: string,
  statement: ts.ImportDeclaration,
  name: string,
): readonly [number, number] | undefined {
  const { name: defaultName, namedBindings } = statement.importClause ?? {};
  if (namedBindings === undefined || !ts.isNamedImports(namedBindings)) return undefined;
  const { elements } = namedBindings;
  const index = elements.findIndex((one) => one.name.text === name);
  const element = elements[index];
  if (element === undefined) return undefined;
  if (elements.length > 1) return nameSpanOf(elements, element, index);
  if (defaultName !== undefined) return [defaultName.getEnd(), namedBindings.getEnd()];
  const end = statement.getEnd();
  return [statement.getStart(), text[end] === "\n" ? end + 1 : end];
}

/** The import of `name` removed from `text`, when no other mention of it is left. */
export function withoutUnusedImport(file: string, text: string, name: string): string {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (isMentioned(source, name)) return text;
  // Stryker disable next-line MethodExpression: equivalent — only an import declaration has an import clause, so importSpanOf finds no span in any other statement
  const spans = source.statements
    .filter(ts.isImportDeclaration)
    .map((statement) => importSpanOf(text, statement, name));
  const span = spans.find((one) => one !== undefined);
  return span === undefined ? text : `${text.slice(0, span[0])}${text.slice(span[1])}`;
}
