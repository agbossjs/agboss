import ts from "typescript";
import { applyEdits, type Edit } from "../refactor/edits.js";
import { withoutUnusedImport } from "../refactor/unwire.js";
import { TOOL_TIMEOUT } from "../scaffold/openapi-tool.js";

/**
 * The options a person put on a generated tool (#1625, `--sync`): the `@Tool({ ... })` properties the generator never
 * writes — an `approval`, a `maxResultSize`, `preferInstead`, `parameterPrompts`, the tool's interceptors — and the
 * `timeout` it does write, kept when the tool is generated again for a changed operation, with the imports of the
 * names they use.
 */

const KEPT: readonly string[] = [
  "approval",
  "maxResultSize",
  "preferInstead",
  "parameterPrompts",
  "timeout",
  "toolInterceptors",
  "excludeToolInterceptors",
];

/** A name a kept property uses, and the module it was imported from. */
export interface KeptImport {
  readonly module: string;
  readonly name: string;
}

export interface KeptOption {
  readonly key: string;
  readonly property: string;
  readonly imports: readonly KeptImport[];
}

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
}

/** The `@Tool` options object of a source text, when it has one. */
function toolOptions(source: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
  let found: ts.ObjectLiteralExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isDecorator(node) &&
      ts.isCallExpression(node.expression) &&
      node.expression.expression.getText(source) === "Tool"
    ) {
      const [argument] = node.expression.arguments;
      if (argument !== undefined && ts.isObjectLiteralExpression(argument)) found = argument;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function keyOf(property: ts.ObjectLiteralElementLike): string | undefined {
  return (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
    ts.isIdentifier(property.name)
    ? property.name.text
    : undefined;
}

/** The module an import names: its string; an import whose specifier is no string (a parse error) names none. */
function moduleOf(statement: ts.ImportDeclaration): string | undefined {
  return ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
}

/** The import declarations of a file. */
function importsOf(source: ts.SourceFile): readonly ts.ImportDeclaration[] {
  return source.statements.filter(ts.isImportDeclaration);
}

/** The named imports of a file: each name with its module. */
function namedImports(source: ts.SourceFile): readonly KeptImport[] {
  return importsOf(source)
    .flatMap((statement) => {
      const bindings = statement.importClause?.namedBindings;
      const elements =
        bindings !== undefined && ts.isNamedImports(bindings) ? bindings.elements : [];
      return elements.map((one) => ({ module: moduleOf(statement), name: one.name.text }));
    })
    .filter((one): one is KeptImport => one.module !== undefined);
}

/** Whether a text writes `name` as a word: where the kept property uses a name it imports. */
function mentions(text: string, name: string): boolean {
  return [...text.matchAll(/[\w$]+/gu)].some((word) => word[0] === name);
}

/** The kept properties of the tool in `text` (the file at `file`), as written, with the imports they need. */
export function keptToolOptions(file: string, text: string): readonly KeptOption[] {
  const source = parse(file, text);
  const options = toolOptions(source);
  if (options === undefined) return [];
  const imports = namedImports(source);
  return options.properties.flatMap((property) => {
    const key = KEPT.find((name) => name === keyOf(property));
    if (key === undefined) return [];
    const written = property.getText(source);
    if (written === `timeout: ${TOOL_TIMEOUT}`) return [];
    return [
      { key, property: written, imports: imports.filter((one) => mentions(written, one.name)) },
    ];
  });
}

/** The edits that import `wanted` into the generated file: into the named import of its module, else as a line of its own. */
function importEdits(
  file: string,
  source: ts.SourceFile,
  wanted: readonly KeptImport[],
): readonly Edit[] {
  const have = new Set(namedImports(source).map((one) => one.name));
  const missing = wanted.filter(
    (one, index) =>
      !have.has(one.name) && wanted.findIndex((two) => two.name === one.name) === index,
  );
  const modules = [...new Set(missing.map((one) => one.module))];
  return modules.map((module) => {
    const names = missing.filter((one) => one.module === module).map((one) => one.name);
    const existing = importsOf(source).find((statement) => moduleOf(statement) === module);
    const bindings = existing?.importClause?.namedBindings;
    const last =
      bindings !== undefined && ts.isNamedImports(bindings) ? bindings.elements.at(-1) : undefined;
    return last === undefined
      ? {
          file,
          start: 0,
          end: 0,
          text: `import { ${names.join(", ")} } from ${JSON.stringify(module)};\n`,
        }
      : {
          file,
          start: last.getEnd(),
          end: last.getEnd(),
          text: names.map((name) => `, ${name}`).join(""),
        };
  });
}

/**
 * `generated` (the file at `file`) with the kept properties put back into its `@Tool` options — in the place of the
 * generated one where the generator writes it too — their imports in, and the imports only a replaced one used out.
 */
export function withToolOptions(
  file: string,
  generated: string,
  kept: readonly KeptOption[],
): string {
  const source = parse(file, generated);
  const options = toolOptions(source);
  if (options === undefined) return generated;
  const fresh: KeptOption[] = [];
  const replaced: { readonly written: string; readonly edit: Edit }[] = [];
  for (const one of kept) {
    const own = options.properties.find((property) => keyOf(property) === one.key);
    if (own === undefined) fresh.push(one);
    else if (own.getText(source) !== one.property)
      replaced.push({
        written: own.getText(source),
        edit: { file, start: own.getStart(source), end: own.getEnd(), text: one.property },
      });
  }
  const at = options.getEnd() - 1;
  const changed = fresh.length + replaced.length > 0;
  const edits: Edit[] = [
    ...replaced.map((one) => one.edit),
    { file, start: at, end: at, text: fresh.map((one) => `  ${one.property},\n`).join("") },
    ...importEdits(
      file,
      source,
      kept.flatMap((one) => (changed ? one.imports : [])),
    ),
  ];
  return namedImports(source)
    .filter((one) => replaced.some((two) => mentions(two.written, one.name)))
    .reduce((text, one) => withoutUnusedImport(file, text, one.name), applyEdits(generated, edits));
}
