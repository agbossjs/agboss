import { builtinModules, isBuiltin } from "node:module";
import ts from "typescript";
import { present } from "./present.js";
import type { SourceProject } from "./source-project.js";

/**
 * The import graph of a project (#997, wave 1a): what each source file imports, resolved the way the
 * compiler does, and told apart by what it reaches — another file of the project, the framework, a
 * Node built-in or a third-party package. The transitive closure over the project's own files is
 * what the ambient-I/O check (#1459) and the statelessness check (#1460) walk, so a `fetch()` or a
 * module-level `Map` moved into a helper module is still seen.
 */

/** Where an import leads. */
export type ImportTarget =
  | { readonly kind: "project"; readonly path: string }
  | { readonly kind: "agboss"; readonly module: string }
  | { readonly kind: "builtin"; readonly module: string }
  | { readonly kind: "package"; readonly module: string }
  | { readonly kind: "unresolved" };

/**
 * How a file brings the module in. `type` = erased at run time (`import type`, or only `type`
 * specifiers); `reexport` = `export … from`; `dynamic` = `import("…")`; `require` = `require("…")`.
 */
export type ImportForm = "static" | "type" | "reexport" | "dynamic" | "require";

/** One import of a file. */
export interface ModuleEdge {
  readonly from: string;
  /** The text written in the source; undefined for a dynamic import whose argument is not a literal. */
  readonly specifier: string | undefined;
  readonly form: ImportForm;
  readonly target: ImportTarget;
}

const BUILTINS: ReadonlySet<string> = new Set(builtinModules);

/** The package a specifier names (`@scope/name` or `name`), without its subpath. */
export function packageOf(specifier: string): string {
  return specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
}

const RESOLUTION_CACHES = new WeakMap<SourceProject, ts.ModuleResolutionCache>();
const IMPORT_TARGETS = new WeakMap<SourceProject, Map<string, Map<string, ImportTarget>>>();
const FILE_IMPORTS = new WeakMap<SourceProject, Map<string, readonly ModuleEdge[]>>();

function resolutionCacheOf(project: SourceProject): ts.ModuleResolutionCache {
  let cache = RESOLUTION_CACHES.get(project);
  if (cache === undefined) {
    cache = ts.createModuleResolutionCache(project.root, (name) => name, project.options);
    RESOLUTION_CACHES.set(project, cache);
  }
  return cache;
}

/** The project file a specifier resolves to, as the compiler resolves it; undefined for none. */
function projectPathOf(
  project: SourceProject,
  from: ts.SourceFile,
  specifier: string,
): string | undefined {
  const { resolvedModule } = ts.resolveModuleName(
    specifier,
    from.fileName,
    project.options,
    project.host,
    resolutionCacheOf(project),
  );
  const own =
    resolvedModule === undefined
      ? undefined
      : project.program.getSourceFile(resolvedModule.resolvedFileName);
  return own === undefined ? undefined : project.pathOf(own);
}

/** Where an import of `specifier` written in `from` leads. */
export function importTargetOf(
  project: SourceProject,
  from: ts.SourceFile,
  specifier: string,
): ImportTarget {
  let byFile = IMPORT_TARGETS.get(project);
  if (byFile === undefined) {
    byFile = new Map();
    IMPORT_TARGETS.set(project, byFile);
  }
  let bySpec = byFile.get(from.fileName);
  if (bySpec === undefined) {
    bySpec = new Map();
    byFile.set(from.fileName, bySpec);
  }
  const cached = bySpec.get(specifier);
  if (cached !== undefined) return cached;
  const bare = specifier.replace(/^node:/, "");
  const target = computeTarget(project, from, specifier, bare);
  bySpec.set(specifier, target);
  return target;
}

function computeTarget(
  project: SourceProject,
  from: ts.SourceFile,
  specifier: string,
  bare: string,
): ImportTarget {
  // a `node:` name this Node has no module of is no built-in: it stays a package, with its prefix, so that nothing mistakes it for a pure one;
  // a name of the modules that exist only under `node:` (`node:test`) is a built-in with it, and a package without
  if (BUILTINS.has(bare) || isBuiltin(specifier)) return { kind: "builtin", module: bare };
  const path = projectPathOf(project, from, specifier);
  if (path !== undefined) return { kind: "project", path };
  if (packageOf(specifier).startsWith("@agboss/")) return { kind: "agboss", module: specifier };
  const isPath = specifier.startsWith(".") || specifier.startsWith("/");
  return isPath ? { kind: "unresolved" } : { kind: "package", module: specifier };
}

/** Whether every specifier of an import clause is a type (or the clause is `import type`). */
function isTypeOnly(clause: ts.ImportClause | undefined): boolean {
  if (clause === undefined) return false;
  if (clause.phaseModifier === ts.SyntaxKind.TypeKeyword) return true;
  if (clause.name !== undefined) return false;
  // a clause with no default has bindings
  const bindings = present(clause.namedBindings);
  return (
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  );
}

interface Raw {
  readonly specifier: string | undefined;
  readonly form: ImportForm;
}

const literalOf = (node: ts.Node | undefined): string | undefined =>
  node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined;

/** The import or re-export a declaration writes. */
function declarationImport(node: ts.Node): Raw | undefined {
  if (ts.isImportDeclaration(node))
    return {
      specifier: literalOf(node.moduleSpecifier),
      form: isTypeOnly(node.importClause) ? "type" : "static",
    };
  if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined)
    return {
      specifier: literalOf(node.moduleSpecifier),
      form: node.isTypeOnly ? "type" : "reexport",
    };
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
    return {
      specifier: literalOf(node.moduleReference.expression),
      form: node.isTypeOnly ? "type" : "require",
    };
  return undefined;
}

/** The `import("…")` or `require("…")` a call writes. */
function callImport(node: ts.Node): Raw | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const isDynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
  if (!isDynamic && !isRequire) return undefined;
  return { specifier: literalOf(node.arguments[0]), form: isDynamic ? "dynamic" : "require" };
}

function collect(node: ts.Node, found: Raw[]): void {
  const written = declarationImport(node) ?? callImport(node);
  if (written !== undefined) found.push(written);
  ts.forEachChild(node, (child) => {
    collect(child, found);
  });
}

/** The imports of one source file, in the order written. */
export function importsOf(project: SourceProject, path: string): readonly ModuleEdge[] {
  let byPath = FILE_IMPORTS.get(project);
  if (byPath === undefined) {
    byPath = new Map();
    FILE_IMPORTS.set(project, byPath);
  }
  const cached = byPath.get(path);
  if (cached !== undefined) return cached;
  const file = project.sourceFile(path);
  const edges = file === undefined ? [] : edgesOf(project, path, file);
  byPath.set(path, edges);
  return edges;
}

function edgesOf(project: SourceProject, path: string, file: ts.SourceFile): readonly ModuleEdge[] {
  const raw: Raw[] = [];
  collect(file, raw);
  return raw.map(({ specifier, form }) => ({
    from: path,
    specifier,
    form,
    target:
      specifier === undefined ? { kind: "unresolved" } : importTargetOf(project, file, specifier),
  }));
}

/** The project files `path` imports, directly; `type` imports only with `includeTypes`. */
function directFiles(project: SourceProject, path: string, includeTypes: boolean): string[] {
  return importsOf(project, path).flatMap(({ form, target }) =>
    target.kind === "project" && (includeTypes || form !== "type") ? [target.path] : [],
  );
}

/**
 * The project files `path` reaches through imports, itself first, then breadth-first in written
 * order (a cycle is walked once). Imports erased at run time are left out unless `includeTypes`.
 */
export function reachableFiles(
  project: SourceProject,
  path: string,
  options: { readonly includeTypes?: boolean } = {},
): readonly string[] {
  const seen = [path];
  const visited = new Set(seen);
  for (const current of seen) {
    for (const next of directFiles(project, current, options.includeTypes === true))
      if (!visited.has(next)) {
        visited.add(next);
        seen.push(next);
      }
  }
  return seen;
}

/** The imports of every file `path` reaches (itself included): what the file's code can load at run time. */
export function reachableImports(project: SourceProject, path: string): readonly ModuleEdge[] {
  return reachableFiles(project, path).flatMap((file) => importsOf(project, file));
}
