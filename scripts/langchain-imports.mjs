// #1553: where an `@langchain/*` name or module goes in the adapter
// (`packages/agboss/src/langchain-adapter/`) — the table of what each adapter file exports, read
// from its source, and the rules `rewrite-langchain-imports.mjs` applies with it.
import { readFileSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import ts from "typescript";

export const ADAPTER = "packages/agboss/src/langchain-adapter";
/** The adapter's parts and the barrel's members (the barrel leaves out `openai` and `testing`). */
const PARTS = ["graph", "checkpoints", "messages", "models", "runnables", "openai", "testing"];
const BARREL = new Set(["graph", "checkpoints", "messages", "models", "runnables"]);
/** The part a module reference (`vi.mock`, `import()`, `typeof import()`) maps to. */
const MODULE_PARTS = [
  [/^@langchain\/langgraph$/, "graph"],
  [/^@langchain\/langgraph-checkpoint$/, "checkpoints"],
  [/^@langchain\/core\/runnables\/graph$/, "graph"],
  [/^@langchain\/core\/messages$/, "messages"],
  [/^@langchain\/core\/(runnables|callbacks\/.+|singletons)$/, "runnables"],
  [
    /^@langchain\/core\/(language_models\/.+|outputs|prompts|prompt_values|utils\/function_calling)$/,
    "models",
  ],
  [/^@langchain\/core\/(utils\/testing|tools|utils\/types)$/, "testing"],
  [/^@langchain\/openai$/, "openai"],
];

/** A refusal: the file and what the adapter lacks, or the import the rewrite cannot carry. */
export class RewriteError extends Error {}

export const isLangchain = (specifier) => specifier.startsWith("@langchain/");

const isExported = (statement) =>
  ts.canHaveModifiers(statement) &&
  (ts.getModifiers(statement) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/** The `[name, isValue]` pairs one statement of an adapter file exports. */
function exportsOf(statement, source) {
  if (ts.isExportDeclaration(statement)) {
    const clause = statement.exportClause;
    if (!clause || !ts.isNamedExports(clause)) return [];
    return clause.elements.map((e) => [e.name.text, !statement.isTypeOnly && !e.isTypeOnly]);
  }
  if (!isExported(statement)) return [];
  const isValue = !ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement);
  const names = ts.isVariableStatement(statement)
    ? statement.declarationList.declarations.map((d) => d.name.getText(source))
    : [statement.name?.text];
  return names.filter((name) => name !== undefined).map((name) => [name, isValue]);
}

/** name → the parts that export it and whether each exports a value, from the adapter's sources. */
export function adapterExports(root) {
  const table = new Map();
  for (const part of PARTS) {
    const file = join(root, ADAPTER, `${part}.ts`);
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
    for (const statement of source.statements) {
      for (const [name, isValue] of exportsOf(statement, source)) {
        table.set(name, [...(table.get(name) ?? []), { part, isValue }]);
      }
    }
  }
  return table;
}

/** The part of a module reference, or a refusal naming it. */
export function partOfModule(file, specifier) {
  const found = MODULE_PARTS.find(([pattern]) => pattern.test(specifier));
  if (found) return found[1];
  throw new RewriteError(
    `${file}: no adapter part for the module "${specifier}" — map it in MODULE_PARTS`,
  );
}

/** A test's file: `testing.js` for its names, else the barrel when a part of it exports the name. */
function testTarget(exporters) {
  const testing = exporters.find((e) => e.part === "testing");
  if (testing) return testing;
  const inBarrel = exporters.filter((e) => BARREL.has(e.part));
  return inBarrel.length > 0
    ? { part: "index", isValue: inBarrel.some((e) => e.isValue) }
    : exporters[0];
}

/** The adapter file a named import goes to, for a file of src/ (`inTests` false) or of tests/. */
export function targetOf(table, file, name, isValue, inTests) {
  const exporters = (table.get(name) ?? []).filter((e) => inTests || e.part !== "testing");
  if (exporters.length === 0) {
    throw new RewriteError(`${file}: no adapter file exports "${name}" — add it to ${ADAPTER}/`);
  }
  if (!inTests && exporters.length > 1) {
    const parts = exporters.map((e) => e.part).join(" and ");
    throw new RewriteError(`${file}: "${name}" is exported by ${parts} — one part only`);
  }
  const pick = inTests ? testTarget(exporters) : exporters[0];
  if (isValue && !pick.isValue) {
    throw new RewriteError(
      `${file}: "${name}" is imported as a value, the adapter's ${pick.part}.ts exports a type`,
    );
  }
  return pick.part;
}

/** `../langchain-adapter/graph.js` from the file. */
export function specifierOf(root, file, part) {
  const path = relative(dirname(file), join(root, ADAPTER, `${part}.js`))
    .split(sep)
    .join(posix.sep);
  return path.startsWith(".") ? path : `./${path}`;
}

/** The string literal of a module reference — `import("…")`, `vi.mock("…")`, `typeof import("…")` — or undefined. */
export function referencedModule(node) {
  if (ts.isImportTypeNode(node)) {
    const argument = node.argument;
    return ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal)
      ? argument.literal
      : undefined;
  }
  if (!ts.isCallExpression(node) || !node.arguments[0] || !ts.isStringLiteral(node.arguments[0]))
    return undefined;
  const callee = node.expression;
  const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
  const isMock =
    ts.isPropertyAccessExpression(callee) &&
    /^(mock|doMock|unmock|importActual)$/.test(callee.name.text);
  return isImport || isMock ? node.arguments[0] : undefined;
}
