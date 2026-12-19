import ts from "typescript";

/**
 * The options a person added to a generated tool (#1625, `--sync`): `@Tool({ ... })` properties the generator never
 * writes — an `approval`, a `maxResultSize`, `preferInstead`, `parameterPrompts` — kept when the tool is generated
 * again for a changed operation, with the imports of the names they use.
 */

const KEPT: ReadonlySet<string> = new Set([
  "approval",
  "maxResultSize",
  "preferInstead",
  "parameterPrompts",
]);

/** A name a kept property uses, and the module it was imported from. */
export interface KeptImport {
  readonly module: string;
  readonly name: string;
}

export interface KeptOption {
  readonly property: string;
  readonly imports: readonly KeptImport[];
}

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

/** The named imports of a file: each name with its module. */
function namedImports(source: ts.SourceFile): readonly KeptImport[] {
  return source.statements.filter(ts.isImportDeclaration).flatMap((statement) => {
    const bindings = statement.importClause?.namedBindings;
    return bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      ts.isStringLiteral(statement.moduleSpecifier)
      ? bindings.elements.map((one) => ({
          module: (statement.moduleSpecifier as ts.StringLiteral).text,
          name: one.name.text,
        }))
      : [];
  });
}

/** The identifiers a node writes. */
function identifiersIn(node: ts.Node): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (one: ts.Node): void => {
    if (ts.isIdentifier(one)) names.add(one.text);
    ts.forEachChild(one, visit);
  };
  visit(node);
  return names;
}

/** The source text of each kept property of the tool in `text`, with the imports it needs. */
export function keptToolOptions(text: string): readonly KeptOption[] {
  const source = ts.createSourceFile("tool.ts", text, ts.ScriptTarget.Latest, true);
  const options = toolOptions(source);
  if (options === undefined) return [];
  const imports = namedImports(source);
  return options.properties.flatMap((property) => {
    const key = keyOf(property);
    if (key === undefined || !KEPT.has(key)) return [];
    const used = identifiersIn(property);
    return [
      { property: property.getText(source), imports: imports.filter((one) => used.has(one.name)) },
    ];
  });
}

/** The generated file with `wanted` imported: into the import of its module when it has one, else as a new line. */
function withImports(generated: string, wanted: readonly KeptImport[]): string {
  const source = ts.createSourceFile("tool.ts", generated, ts.ScriptTarget.Latest, true);
  const have = namedImports(source);
  let out = generated;
  const added: string[] = [];
  for (const one of wanted.filter((one) => !have.some((had) => had.name === one.name))) {
    const existing = source.statements
      .filter(ts.isImportDeclaration)
      .find(
        (statement) =>
          ts.isStringLiteral(statement.moduleSpecifier) &&
          statement.moduleSpecifier.text === one.module,
      );
    const bindings = existing?.importClause?.namedBindings;
    if (bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.length > 0) {
      const last = bindings.elements[bindings.elements.length - 1];
      if (last !== undefined)
        out = `${out.slice(0, last.getEnd())}, ${one.name}${out.slice(last.getEnd())}`;
    } else added.push(`import { ${one.name} } from ${JSON.stringify(one.module)};`);
  }
  return added.length === 0 ? out : `${added.join("\n")}\n${out}`;
}

/** `generated` with the kept properties put back into its `@Tool` options, and their imports in. */
export function withToolOptions(generated: string, kept: readonly KeptOption[]): string {
  if (kept.length === 0) return generated;
  const source = ts.createSourceFile("tool.ts", generated, ts.ScriptTarget.Latest, true);
  const options = toolOptions(source);
  if (options === undefined) return generated;
  const present = new Set(options.properties.flatMap((property) => keyOf(property) ?? []));
  const fresh = kept.filter((one) => !present.has(/^\s*(\w+)/u.exec(one.property)?.[1] ?? ""));
  const at = options.getEnd() - 1;
  const body = `${generated.slice(0, at)}${fresh.map((one) => `  ${one.property},\n`).join("")}${generated.slice(at)}`;
  return withImports(
    body,
    fresh.flatMap((one) => one.imports),
  );
}
