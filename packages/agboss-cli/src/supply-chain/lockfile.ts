import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  isLocalSpecifier,
  isRecord,
  isScopeAlias,
  npmAliasTarget,
  type DeclaredDependencies,
  type LockedPackage,
  type LockfileRead,
} from "./lockfile-types.js";
import { npmLockPackages } from "./npm-lock.js";
import { pnpmLockPackages } from "./pnpm-lock.js";
import { isBerryLock, yarnLockPackages } from "./yarn-lock.js";

/**
 * The project's lockfile and the `@agboss/*` packages it resolves (#1485). The lockfile is the one
 * `agboss build` digests into the manifest (`lockfileDigest`): the nearest of `package-lock.json`,
 * `pnpm-lock.yaml`, `yarn.lock` from the project's root up — so what is verified is what is sealed.
 */

/** The lockfile names `agboss build` and the supply-chain stage both look for, in order. */
export const LOCKFILES = [
  "npm-shrinkwrap.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
] as const;

/** The lockfiles of every format that `dir` holds. */
export const lockfilesIn = (dir: string): string[] =>
  LOCKFILES.map((name) => join(dir, name)).filter((file) => existsSync(file));

/** The nearest folder from `root` up that holds a lockfile, and the lockfiles it holds; undefined for a project with none. */
function nearestLockfiles(root: string): readonly [string, ...string[]] | undefined {
  for (let dir = root; ; dir = dirname(dir)) {
    const [first, ...rest] = lockfilesIn(dir);
    if (first !== undefined) return [first, ...rest];
    if (dirname(dir) === dir) return undefined;
  }
}

/** The nearest lockfile from `root` up; undefined for a project with none. */
export const nearestLockfile = (root: string): string | undefined => nearestLockfiles(root)?.[0];

const tableOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

/** The dependency tables of the `package.json` beside the lockfile; empty where it is not readable. */
export function declaredDependenciesOf(directory: string): DeclaredDependencies {
  const file = join(directory, "package.json");
  let parsed: unknown = {};
  try {
    // Stryker disable next-line StringLiteral: equivalent: with no encoding the file is read as a Buffer, which `JSON.parse` reads as the same text
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // none readable: nothing is known to be development-only
  }
  const manifest = tableOf(parsed);
  const dependencies = tableOf(manifest.dependencies);
  const optional = tableOf(manifest.optionalDependencies);
  const development = tableOf(manifest.devDependencies);
  const specifiers: Record<string, string> = {};
  for (const table of [development, optional, dependencies])
    for (const [name, value] of Object.entries(table))
      if (typeof value === "string") specifiers[name] = value;
  return {
    runtime: new Set([...Object.keys(dependencies), ...Object.keys(optional)]),
    development: new Set(Object.keys(development)),
    specifiers,
  };
}

/** A package `package.json` names as a path or a workspace and no registry copy of it is in the lockfile. */
function declaredLocals(
  declared: DeclaredDependencies,
  found: readonly LockedPackage[],
): readonly LockedPackage[] {
  return Object.entries(declared.specifiers)
    .filter(([name, spec]) => name.startsWith("@agboss/") && isLocalSpecifier(spec))
    .filter(([name]) => !found.some((one) => one.name === name && one.source === "local"))
    .map(([name]): LockedPackage => ({
      name,
      version: "",
      integrity: undefined,
      source: "local",
      developmentOnly: false,
    }));
}

/** A package `package.json` installs under another name, where either name is in the scope: an `npm:` alias. */
function declaredAliases(declared: DeclaredDependencies): readonly LockedPackage[] {
  return Object.entries(declared.specifiers).flatMap(([name, specifier]) => {
    const target = npmAliasTarget(specifier);
    if (target === undefined || !isScopeAlias(name, target)) return [];
    const reported = name.startsWith("@agboss/") ? name : target;
    return [
      {
        name: reported,
        version: "",
        integrity: undefined,
        source: "alias" as const,
        developmentOnly: false,
      },
    ];
  });
}

/** `developmentOnly` stays `true` only where `package.json` does not install the package for production too. */
const refined = (
  one: LockedPackage,
  declared: DeclaredDependencies,
  isYarn: boolean,
): LockedPackage => ({
  ...one,
  developmentOnly:
    !declared.runtime.has(one.name) &&
    (isYarn ? declared.development.has(one.name) : one.developmentOnly),
});

/** Two formats side by side: which one the package manager installed from is not known, so neither is trusted. */
const ambiguousLockfile = (file: string): LockfileRead => ({
  kind: "unsupported",
  file,
  reason:
    "more than one lockfile format is in the project's folder, and the one the install used is not known",
});

/** What a lockfile's text gives: the packages of the scope and whether it is Yarn's, or why it cannot be read. */
function parsedOf(
  file: string,
  text: string,
): { readonly found: readonly LockedPackage[]; readonly isYarn: boolean } | string {
  try {
    if (/bun\.lockb?$/u.test(file)) return "Bun's lockfile format is not supported";
    const isYarn = file.endsWith("yarn.lock");
    if (isYarn && isBerryLock(text)) return "Yarn Berry's lockfile format is not supported";
    const found = file.endsWith("pnpm-lock.yaml")
      ? pnpmLockPackages(text)
      : isYarn
        ? yarnLockPackages(text)
        : npmLockPackages(JSON.parse(text));
    return found === undefined ? "the lockfile's version is not supported" : { found, isYarn };
  } catch {
    return "the lockfile is not readable";
  }
}

/** The `@agboss/*` packages of the project's lockfile at `root`, or why none can be read. */
export function readLockfile(root: string): LockfileRead {
  const files = nearestLockfiles(root);
  if (files === undefined) return { kind: "none" };
  const [file, ...others] = files;
  if (others.length > 0) return ambiguousLockfile(file);
  const parsed = parsedOf(file, readFileSync(file, "utf8"));
  if (typeof parsed === "string") return { kind: "unsupported", file, reason: parsed };
  const declared = declaredDependenciesOf(dirname(file));
  const packages = [
    ...parsed.found.map((one) => refined(one, declared, parsed.isYarn)),
    ...declaredLocals(declared, parsed.found),
    ...declaredAliases(declared),
  ];
  return { kind: "read", file, packages };
}
