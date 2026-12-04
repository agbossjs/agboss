import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ModuleEdge } from "./module-graph.js";
import type { SourceProject } from "./source-project.js";

/**
 * Where the compiler and the runtime may not agree (#1467). The digest follows an import as the compiler resolves it — with the
 * `types` condition of a `package.json`, `paths`, the `.js` → `.ts` mapping — while the runtime that loads the suites resolves it
 * with its own conditions. A closure that depends on a resolution the two can disagree on is not vouched for: a package.json
 * beside the files, an `imports` map with a `types` condition, a bare specifier that lands in the project's own source, a
 * JavaScript file the specifier names, a URL. It is said, never guessed.
 */

const SCRIPT = /\.(?:[cm]?js|jsx)$/;

/** The text of a package.json of the project, parsed; undefined for none or for one that is not JSON. */
function manifestOf(
  path: string,
): { readonly broken: boolean; readonly value?: unknown } | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return { broken: false, value: JSON.parse(readFileSync(path, "utf8")) as unknown };
  } catch {
    return { broken: true };
  }
}

/** Whether a `types` key is anywhere in a value (a condition of an `imports` or `exports` map). */
function hasTypesCondition(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(([key, one]) => key === "types" || hasTypesCondition(one));
}

/** A package.json between a file and the project's root: its `type`, `imports` and `exports` scope the file, and are read by the runtime on its own terms. */
export function scopeConcern(project: SourceProject, file: string): string | undefined {
  let dir = dirname(join(project.root, file));
  while (dir !== project.root && dir.startsWith(project.root)) {
    if (existsSync(join(dir, "package.json")))
      return "a package.json of its own scopes this file: the compiler and the runtime read its imports and exports differently";
    dir = dirname(dir);
  }
  return undefined;
}

/** Whether a `paths` pattern of the compiler options matches the specifier: the runtime honours it the same way. */
const isMapped = (project: SourceProject, specifier: string): boolean =>
  Object.keys(project.options.paths ?? {}).some((pattern) => {
    const star = pattern.indexOf("*");
    return star < 0
      ? pattern === specifier
      : specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1));
  });

/**
 * Whether a path import lands inside the project's root. One that leaves it names a sibling package or a dependency: those are not
 * the project's source, the analysis never opens them, and they are not the closure's to vouch for.
 */
const isInside = (project: SourceProject, edge: ModuleEdge): boolean => {
  const path = relative(
    project.root,
    resolve(dirname(join(project.root, edge.from)), edge.specifier ?? ""),
  );
  return !path.startsWith("..") && !isAbsolute(path);
};

type Check = (project: SourceProject, edge: ModuleEdge, specifier: string) => string | undefined;

const isPathSpecifier = (specifier: string): boolean =>
  specifier.startsWith(".") || specifier.startsWith("/");

const urlConcern: Check = (_project, _edge, specifier) =>
  !specifier.startsWith("node:") && /^[a-z][a-z0-9+.-]*:/i.test(specifier)
    ? `${specifier} is a URL: it is not a file of the project`
    : undefined;

const unresolvedConcern: Check = (project, edge, specifier) =>
  isPathSpecifier(specifier) && edge.target.kind === "unresolved" && isInside(project, edge)
    ? `${specifier} is not a TypeScript file of the project: its code is not digested`
    : undefined;

const importsMapConcern: Check = (project, _edge, specifier) => {
  if (!specifier.startsWith("#")) return undefined;
  const manifest = manifestOf(join(project.root, "package.json"));
  return manifest?.broken === true ||
    hasTypesCondition((manifest?.value as { imports?: unknown } | undefined)?.imports)
    ? `${specifier} is resolved through an imports map the runtime may read with other conditions than the compiler`
    : undefined;
};

const bareConcern: Check = (project, edge, specifier) =>
  edge.target.kind === "project" &&
  !isPathSpecifier(specifier) &&
  !specifier.startsWith("#") &&
  !isMapped(project, specifier)
    ? `${specifier} is not a path but lands in the project's own source: the runtime resolves it from node_modules or an exports map`
    : undefined;

const scriptConcern: Check = (project, edge, specifier) => {
  if (!isPathSpecifier(specifier) || !SCRIPT.test(specifier) || edge.target.kind !== "project")
    return undefined;
  const literal = resolve(dirname(join(project.root, edge.from)), specifier);
  return existsSync(literal) && literal !== resolve(project.root, edge.target.path)
    ? `${specifier} names a JavaScript file that stands beside the TypeScript source it resolves to`
    : undefined;
};

const CHECKS: readonly Check[] = [
  urlConcern,
  unresolvedConcern,
  importsMapConcern,
  bareConcern,
  scriptConcern,
];

/** What is wrong with one import of a project file, when the compiler's and the runtime's resolution may differ. */
export function specifierConcern(project: SourceProject, edge: ModuleEdge): string | undefined {
  const { specifier } = edge;
  if (specifier === undefined) return undefined;
  for (const check of CHECKS) {
    const concern = check(project, edge, specifier);
    if (concern !== undefined) return concern;
  }
  return undefined;
}
