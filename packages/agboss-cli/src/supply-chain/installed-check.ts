import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse } from "yaml";
import { isRecord } from "./lockfile-types.js";
import type { ProvenanceEntry, ProvenanceFailure } from "./verify-package.js";

/**
 * The installed tree against what was verified (#1485). The lockfile is what `npm ci` should have installed and
 * the attestation is about the tarball it names; what runs is the copy of `node_modules` the application resolves
 * its imports from. So for every verified package the copy is looked for the way Node looks for it — from the
 * application's folder up to the lockfile's, the nearest `node_modules/<name>` — and fails closed when it is not
 * there, is not readable, is another version, or the package manager's own record of that install pins other bytes
 * (npm: `node_modules/.package-lock.json`; pnpm: `node_modules/.pnpm/lock.yaml`; Yarn Classic keeps no sha512, so
 * for it the version is all there is). A package that is a link keeps no integrity there: it is not a registry copy.
 */

const mismatch = (message: string): ProvenanceFailure => ({
  code: "supply-chain.provenance-mismatch",
  message,
});

/** A JSON file as a record; undefined where it is missing or is not one. */
function jsonOf(file: string): Record<string, unknown> | undefined {
  try {
    // Stryker disable next-line StringLiteral: equivalent: with no encoding the file is read as a Buffer, which `JSON.parse` reads as the same text
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    // not readable: not there
  }
  return undefined;
}

/** The folders Node looks in, from the application's folder up to the lockfile's (the lockfile's alone where the application is not inside it). */
export function searchedFolders(appRoot: string, lockDir: string): string[] {
  const top = resolve(lockDir);
  const from = relative(top, resolve(appRoot));
  if (from === ".." || from.startsWith(`..${sep}`) || isAbsolute(from)) return [top];
  const folders: string[] = [];
  // the application is inside the lockfile's folder: the walk up reaches it
  for (let dir = resolve(appRoot); ; dir = dirname(dir)) {
    folders.push(dir);
    if (dir === top) return folders;
  }
}

/** The integrity npm recorded for the copy at `modules/<name>`; undefined where it recorded none. */
function npmRecord(modules: string, name: string): string | undefined {
  const packages = jsonOf(join(modules, ".package-lock.json"))?.packages;
  const entry = isRecord(packages) ? packages[`node_modules/${name}`] : undefined;
  return isRecord(entry) && typeof entry.integrity === "string" ? entry.integrity : undefined;
}

/** The integrity pnpm recorded for `name@version` in its virtual store's lockfile. */
function pnpmRecord(modules: string, name: string, version: string): string | undefined {
  const parsed = yamlOf(join(modules, ".pnpm", "lock.yaml"));
  const packages = isRecord(parsed) && isRecord(parsed.packages) ? parsed.packages : {};
  const entry = packages[`${name}@${version}`] ?? packages[`/${name}@${version}`];
  const resolution = isRecord(entry) ? entry.resolution : undefined;
  return isRecord(resolution) && typeof resolution.integrity === "string"
    ? resolution.integrity
    : undefined;
}

/** A YAML file as it parses; undefined where it is missing or is not YAML. */
function yamlOf(file: string): unknown {
  try {
    // Stryker disable next-line StringLiteral: equivalent: with no encoding the file is read as a Buffer, which the parser reads as the same text
    return parse(readFileSync(file, "utf8"));
  } catch {
    // not readable: not there
  }
  return undefined;
}

/** Why the copy found at `modules` is not the verified one; undefined where it is. */
function copyProblem(
  modules: string,
  lockName: string,
  name: string,
  entry: ProvenanceEntry,
  version: unknown,
): string | undefined {
  if (typeof version !== "string") return "its installed package.json cannot be read";
  if (version !== entry.version)
    return `${version} is what is installed, not the version that was verified`;
  const recorded =
    lockName === "pnpm-lock.yaml"
      ? pnpmRecord(modules, name, version)
      : lockName === "yarn.lock"
        ? entry.integrity
        : npmRecord(modules, name);
  if (recorded === undefined)
    return "the install keeps no record of the bytes it installed, or it is a link, not a registry copy";
  return recorded === entry.integrity
    ? undefined
    : "the install pins other bytes than the lockfile and the attestation";
}

/** One verified package against the tree. */
function problemOf(
  folders: readonly string[],
  lockName: string,
  name: string,
  entry: ProvenanceEntry,
): string | undefined {
  for (const dir of folders) {
    const modules = join(dir, "node_modules");
    const file = join(modules, name, "package.json");
    if (existsSync(file)) return copyProblem(modules, lockName, name, entry, jsonOf(file)?.version);
  }
  return entry.developmentOnly
    ? undefined
    : "it is not installed where the application resolves it";
}

/** Every verified package that is not what the application would load; the overridden ones are not held to bytes nobody verified. */
export function installedProblems(
  appRoot: string,
  lockFile: string,
  verified: ReadonlyMap<string, ProvenanceEntry>,
): ProvenanceFailure[] {
  const folders = searchedFolders(appRoot, dirname(lockFile));
  const lockName = basename(lockFile);
  return [...verified].flatMap(([name, entry]) => {
    if (entry.status !== "verified") return [];
    const why = problemOf(folders, lockName, name, entry);
    return why === undefined ? [] : [mismatch(`${name}@${entry.version}: ${why}`)];
  });
}

/** The version of `name` the application resolves, where it is installed and readable. */
export function installedVersionOf(
  appRoot: string,
  lockFile: string,
  name: string,
): string | undefined {
  for (const dir of searchedFolders(appRoot, dirname(lockFile))) {
    const file = join(dir, "node_modules", name, "package.json");
    if (existsSync(file)) {
      const version = jsonOf(file)?.version;
      return typeof version === "string" ? version : undefined;
    }
  }
  return undefined;
}
