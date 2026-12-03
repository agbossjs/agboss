import ts from "typescript";

/**
 * The normalized form of a piece of source (#997, wave 1a; the grain decision 50 of #1453 fixes for
 * the component source digest of #1466, reused by #863 and #1461): the syntax tree as a token stream
 * — node kinds and token texts — without whitespace, comments or line breaks; string literals by
 * their value, so the quotes written do not matter; module specifiers with POSIX separators. Two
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

function emit(node: ts.Node, file: ts.SourceFile, out: string[]): void {
  if (isJsDoc(node)) return;
  const children = node.getChildren(file).filter((child) => !isJsDoc(child));
  if (children.length === 0) out.push(leafText(node, file));
  else {
    out.push(`(${kindOf(node)}`);
    for (const child of children) emit(child, file, out);
    out.push(")");
  }
}

/** The normalized text of a node: tokens joined by single spaces. */
export function normalizedTextOf(node: ts.Node): string {
  const out: string[] = [];
  emit(node, node.getSourceFile(), out);
  return out.join(" ");
}
