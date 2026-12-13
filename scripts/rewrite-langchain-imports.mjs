#!/usr/bin/env node
// #1553: every `@langchain/*` import of `packages/agboss/{src,tests}` through the adapter
// (`packages/agboss/src/langchain-adapter/`). Deterministic and idempotent: a second run changes
// nothing, so after a rebase the import headers are regenerated, never merged by hand.
//   node scripts/rewrite-langchain-imports.mjs            → check: lists the files it would change, exit 1 if any
//   node scripts/rewrite-langchain-imports.mjs --write    → rewrites them and turns the lint gate on
//                                                           (`LANGCHAIN_GATE` in scripts/eslint-isolation.mjs)
//   --root <dir>  another repository root (the tests run it on fixtures)
//
// A named import goes to the adapter file that exports the name (read from the adapter's own
// sources): in `src/` the part (`graph.js`, `messages.js`, …) — a module loads only the LangChain
// entries it names —, in `tests/` the barrel `index.js`, `testing.js` for the test-only names. A
// module reference — `vi.mock("…")`, `import("…")`, `typeof import("…")` — goes to the part its
// module maps to, so a mock replaces what `src/` imports. Each new declaration takes the place of
// the first one that feeds it, formatted by Prettier (the repository's config). Anything it cannot
// map — a name no adapter file exports, a default or namespace import, a re-export, a lint directive
// above an import it removes — stops the run before any file is written (exit 2): the adapter is
// completed by hand, then the run repeated.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as prettier from "prettier";
import ts from "typescript";
import {
  ADAPTER,
  RewriteError,
  adapterExports,
  isLangchain,
  partOfModule,
  referencedModule,
  specifierOf,
  targetOf,
} from "./langchain-imports.mjs";

export { adapterExports } from "./langchain-imports.mjs";
export const GATE_OFF = "export const LANGCHAIN_GATE = false;";
export const GATE_ON = "export const LANGCHAIN_GATE = true;";

/** The import declaration of one target, formatted as Prettier formats it. */
async function declarationOf(file, specifier, names) {
  const allTypes = names.every((n) => n.isType);
  const list = names.map((n) => `${!allTypes && n.isType ? "type " : ""}${n.text}`).join(", ");
  const text = `import ${allTypes ? "type " : ""}{ ${list} } from "${specifier}";\n`;
  const options = (await prettier.resolveConfig(file)) ?? {};
  return (await prettier.format(text, { ...options, filepath: file })).trimEnd();
}

/** A lint, type or mutation directive right above a statement: it would apply to the next line once the statement goes. */
function directiveAbove(text, statement) {
  return (ts.getLeadingCommentRanges(text, statement.pos) ?? []).some(({ pos, end }) =>
    /eslint-|@ts-|prettier-ignore|Stryker/.test(text.slice(pos, end)),
  );
}

/** The named bindings of an `@langchain/*` import declaration, or a refusal; undefined for any other statement. */
function langchainImportOf(file, statement) {
  const isModuleStatement = ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement);
  if (!isModuleStatement || !statement.moduleSpecifier) return undefined;
  const specifier = statement.moduleSpecifier.text;
  if (!isLangchain(specifier)) return undefined;
  if (ts.isExportDeclaration(statement))
    throw new RewriteError(`${file}: re-export of "${specifier}"`);
  const clause = statement.importClause;
  if (!clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
    throw new RewriteError(`${file}: a default, namespace or bare import of "${specifier}"`);
  }
  return clause;
}

/** Each adapter target's names, in order of appearance, and the declaration each first appears in. */
function groupsOf(context, statements) {
  const groups = new Map();
  for (const { statement, clause } of statements) {
    for (const element of clause.namedBindings.elements) {
      const isType = clause.isTypeOnly || element.isTypeOnly;
      const imported = (element.propertyName ?? element.name).text;
      const part = targetOf(context.table, context.file, imported, !isType, context.inTests);
      const group = groups.get(part) ?? { at: statement, names: [] };
      const text = element.propertyName ? `${imported} as ${element.name.text}` : imported;
      const known = group.names.find((n) => n.text === text);
      if (known) known.isType &&= isType;
      else group.names.push({ text, isType });
      groups.set(part, group);
    }
  }
  return groups;
}

/** The module references of a file's code: `import("…")`, `vi.mock("…")`, `typeof import("…")`. */
function referencesOf(source) {
  const found = [];
  const visit = (node) => {
    const literal = referencedModule(node);
    if (literal && isLangchain(literal.text)) found.push(literal);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The text edits of a file's declarations: each target's declaration in place of the first feeding it, the rest removed. */
async function declarationEdits(context, statements) {
  const { root, file, text, source } = context;
  const byStatement = new Map();
  for (const [part, group] of [...groupsOf(context, statements)].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const made = await declarationOf(file, specifierOf(root, file, part), group.names);
    byStatement.set(group.at, [...(byStatement.get(group.at) ?? []), made]);
  }
  return statements.map(({ statement }) => {
    const made = byStatement.get(statement);
    if (!made && directiveAbove(text, statement)) {
      throw new RewriteError(
        `${file}: a directive comment above an import it removes — move it first`,
      );
    }
    const end = text[statement.end] === "\n" ? statement.end + 1 : statement.end;
    return { start: statement.getStart(source), end, text: made ? `${made.join("\n")}\n` : "" };
  });
}

/** The file's text with its `@langchain/*` references through the adapter, or `undefined` when it has none. */
export async function rewrite(root, file, text, table) {
  const inTests = relative(root, file).split(sep).includes("tests");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const context = { root, file, text, source, table, inTests };
  const statements = source.statements
    .map((statement) => ({ statement, clause: langchainImportOf(file, statement) }))
    .filter(({ clause }) => clause !== undefined);
  const references = referencesOf(source);
  if (statements.length === 0 && references.length === 0) return undefined;
  const edits = [
    ...(await declarationEdits(context, statements)),
    ...references.map((literal) => ({
      start: literal.getStart(source) + 1,
      end: literal.end - 1,
      text: specifierOf(root, file, partOfModule(file, literal.text)),
    })),
  ].sort((a, b) => b.start - a.start);
  const out = edits.reduce(
    (acc, edit) => acc.slice(0, edit.start) + edit.text + acc.slice(edit.end),
    text,
  );
  return out === text ? undefined : out;
}

/** Every `.ts` file of packages/agboss/{src,tests} outside the adapter, sorted. */
export function filesOf(root) {
  const files = [];
  for (const dir of ["packages/agboss/src", "packages/agboss/tests"]) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })) {
      const file = join(root, dir, entry);
      const inAdapter = !relative(join(root, ADAPTER), file).startsWith("..");
      if (/\.[mc]?ts$/.test(entry) && !entry.split(sep).includes("node_modules") && !inAdapter)
        files.push(file);
    }
  }
  return files.sort();
}

/** The files the run changes — all planned before any is written —, rewritten and the gate turned on when `write`. */
export async function run(root, { write }) {
  const table = adapterExports(root);
  const rewritten = [];
  for (const file of filesOf(root)) {
    const text = readFileSync(file, "utf8");
    const next = text.includes("@langchain/") ? await rewrite(root, file, text, table) : undefined;
    if (next !== undefined) rewritten.push([file, next]);
  }
  const gateFile = join(root, "scripts/eslint-isolation.mjs");
  const gate = readFileSync(gateFile, "utf8");
  if (write) {
    for (const [file, next] of rewritten) writeFileSync(file, next);
    if (gate.includes(GATE_OFF)) writeFileSync(gateFile, gate.replace(GATE_OFF, GATE_ON));
  }
  const changed = rewritten.map(([file]) => relative(root, file));
  return gate.includes(GATE_OFF) ? [...changed, "scripts/eslint-isolation.mjs"] : changed;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--root");
  const root = resolve(
    at === -1 ? join(dirname(fileURLToPath(import.meta.url)), "..") : process.argv[at + 1],
  );
  const write = process.argv.includes("--write");
  try {
    const changed = await run(root, { write });
    for (const file of changed) console.log(`${write ? "rewrote" : "would rewrite"} ${file}`);
    console.log(`${changed.length} file(s) ${write ? "rewritten" : "to rewrite"}`);
    process.exitCode = !write && changed.length > 0 ? 1 : 0;
  } catch (error) {
    if (!(error instanceof RewriteError)) throw error;
    console.error(`rewrite-langchain-imports: ${error.message}`);
    process.exitCode = 2;
  }
}
