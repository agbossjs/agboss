import ts from "typescript";

/**
 * The options a person added to a generated tool (#1625, `--sync`): `@Tool({ ... })` properties the generator never
 * writes — an `approval`, a `maxResultSize`, `preferInstead`, `parameterPrompts` — kept when the tool is generated
 * again for a changed operation.
 */

const KEPT: ReadonlySet<string> = new Set([
  "approval",
  "maxResultSize",
  "preferInstead",
  "parameterPrompts",
]);

/** The `@Tool` options object of a source text, when it has one. */
function toolOptions(source: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
  let found: ts.ObjectLiteralExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isDecorator(node) &&
      ts.isCallExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "Tool"
    ) {
      const [argument] = node.expression.arguments;
      if (argument !== undefined && ts.isObjectLiteralExpression(argument)) found = argument;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const keyOf = (property: ts.ObjectLiteralElementLike): string | undefined =>
  (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
  ts.isIdentifier(property.name)
    ? property.name.text
    : undefined;

/** The source text of each kept property of the tool in `text`, and the imports of the names they use. */
export function keptToolOptions(
  text: string,
): readonly { readonly property: string; readonly imports: readonly string[] }[] {
  const source = ts.createSourceFile("tool.ts", text, ts.ScriptTarget.Latest, true);
  const options = toolOptions(source);
  if (options === undefined) return [];
  const imports = source.statements
    .filter(ts.isImportDeclaration)
    .map((one) => one.getText(source));
  return options.properties.flatMap((property) => {
    const key = keyOf(property);
    if (key === undefined || !KEPT.has(key)) return [];
    const body = property.getText(source);
    return [
      {
        property: body,
        imports: imports.filter((line) =>
          [...body.matchAll(/\b[A-Z]\w*/gu)].some((name) =>
            new RegExp(`\\b${name[0]}\\b`, "u").test(line),
          ),
        ),
      },
    ];
  });
}

/** `generated` with the kept properties put back into its `@Tool` options, and their imports above. */
export function withToolOptions(
  generated: string,
  kept: readonly { readonly property: string; readonly imports: readonly string[] }[],
): string {
  if (kept.length === 0) return generated;
  const source = ts.createSourceFile("tool.ts", generated, ts.ScriptTarget.Latest, true);
  const options = toolOptions(source);
  if (options === undefined) return generated;
  const at = options.getEnd() - 1;
  const present = new Set(options.properties.flatMap((property) => keyOf(property) ?? []));
  const lines = kept
    .filter((one) => !present.has(/^\s*(\w+)/u.exec(one.property)?.[1] ?? ""))
    .map((one) => `  ${one.property},\n`);
  const imports = [...new Set(kept.flatMap((one) => one.imports))].filter(
    (line) => !generated.includes(line),
  );
  const body = `${generated.slice(0, at)}${lines.join("")}${generated.slice(at)}`;
  return imports.length === 0 ? body : `${imports.join("\n")}\n${body}`;
}
