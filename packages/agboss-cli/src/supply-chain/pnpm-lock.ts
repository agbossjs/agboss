import { parse } from "yaml";
import {
  isRecord,
  isScopeAlias,
  npmAliasTarget,
  sha512IntegrityOf,
  type LockedPackage,
} from "./lockfile-types.js";

/**
 * `pnpm-lock.yaml` of lockfile version 6 or 9 (#1485). A registry package has an entry in `packages` with the
 * `integrity` of its resolution; a workspace member is a `link:` (or `file:`) in an importer's table and a package
 * with a `directory` or a `file:` tarball in `packages`. Version 6 says `dev` on each package; version 9 does not,
 * so there a package is development-only when an importer lists it under `devDependencies` and none lists it
 * anywhere else — a package reached only through another stays `false`, never guessed.
 */

/** `[name, version]` of a `packages` key: `/@agboss/core@0.1.1(peer@1)` (6) or `@agboss/core@0.1.1` (9). */
function splitKey(key: string): readonly [string, string] {
  const bare = key.replace(/^\//u, "").replace(/\(.*/u, "");
  const at = bare.lastIndexOf("@");
  return [bare.slice(0, at), bare.slice(at + 1)];
}

const FIELDS = ["dependencies", "optionalDependencies", "devDependencies"] as const;

/** The importers' tables of one field, as `[name, entry]` pairs. */
const entriesOf = (importers: unknown, field: (typeof FIELDS)[number]): [string, unknown][] =>
  Object.values(isRecord(importers) ? importers : {}).flatMap((importer) => {
    const table = isRecord(importer) ? importer[field] : undefined;
    return Object.entries(isRecord(table) ? table : {});
  });

/** The package names an importer table lists, by whether the importer installs them for production. */
function importerNames(importers: unknown): {
  readonly runtime: Set<string>;
  readonly development: Set<string>;
} {
  const names = (field: (typeof FIELDS)[number]): string[] =>
    entriesOf(importers, field).map(([name]) => name);
  return {
    runtime: new Set([...names("dependencies"), ...names("optionalDependencies")]),
    development: new Set(names("devDependencies")),
  };
}

/** Whether an importer's entry is a `link:` or a `file:` version: the project's own code. */
const isLinked = (entry: unknown): boolean =>
  isRecord(entry) && typeof entry.version === "string" && /^(?:link|file):/u.test(entry.version);

/** What pnpm writes as the version of a registry package: a plain semver, then peer suffixes `(…)` that may nest and name anything. */
const DIRECT =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?(?:\((?:[^()]|\([^()]*\))*\))*$/u;

/**
 * The name of the scope an importer's entry puts somewhere it is not, or undefined when it does not. A positive
 * grammar that fails closed: an entry is the package it is named for only when its version is a plain semver (peers
 * allowed) or a `link:` / `file:` path (`linkedNames` takes those); a package of the scope under any other version —
 * `name@version`, `npm:…`, odd case, a space, another encoding, none — is not that package, whatever it looks like.
 * A name outside the scope is reported only when its version names a package of the scope.
 */
function aliasOf(name: string, entry: unknown): string | undefined {
  const viaSpecifier = specifierAlias(name, entry);
  if (viaSpecifier !== undefined) return viaSpecifier;
  const version = isRecord(entry) ? entry.version : undefined;
  if (typeof version !== "string") return name.startsWith("@agboss/") ? name : undefined;
  return DIRECT.test(version) || /^(?:link|file):/u.test(version)
    ? undefined
    : otherThan(name, version);
}

/** The package of the scope an `npm:` specifier puts under another name, where either name is in the scope. */
function specifierAlias(name: string, entry: unknown): string | undefined {
  const specifier = isRecord(entry) ? entry.specifier : undefined;
  const target = typeof specifier === "string" ? npmAliasTarget(specifier) : undefined;
  if (target === undefined || !isScopeAlias(name, target)) return undefined;
  return name.startsWith("@agboss/") ? name : target;
}

/** The package of the scope a version that is not a semver or a path puts under `name`: `name` itself, or the one the version names. */
function otherThan(name: string, version: string): string | undefined {
  if (name.startsWith("@agboss/")) return name;
  const text = version.trim().toLowerCase();
  if (!text.startsWith("@agboss/")) return undefined;
  const at = text.indexOf("@", 1);
  return at === -1 ? text : text.slice(0, at);
}

/** The packages of the scope an importer lists under another name, or under a version that is not theirs. */
const aliasedNames = (importers: unknown): string[] =>
  FIELDS.flatMap((field) => entriesOf(importers, field)).flatMap(([name, entry]) => {
    const alias = aliasOf(name, entry);
    return alias === undefined ? [] : [alias];
  });

/** The `@agboss/*` links an importer names. */
const linkedNames = (importers: unknown): string[] =>
  FIELDS.flatMap((field) => entriesOf(importers, field))
    .filter(([name, entry]) => name.startsWith("@agboss/") && isLinked(entry))
    .map(([name]) => name);

/** Whether a package of `packages` is the project's own: a `file:` version, a directory or a `file:` tarball. */
function isLocalResolution(version: string, resolution: Record<string, unknown>): boolean {
  return (
    version.startsWith("file:") ||
    typeof resolution.directory === "string" ||
    (typeof resolution.tarball === "string" && resolution.tarball.startsWith("file:"))
  );
}

/** One entry of `packages`: a package of the scope, with where it comes from. */
function lockedOf(
  key: string,
  entry: unknown,
  major: string,
  names: ReturnType<typeof importerNames>,
): LockedPackage[] {
  const [name, version] = splitKey(key);
  if (!name.startsWith("@agboss/") || !isRecord(entry)) return [];
  const resolution = isRecord(entry.resolution) ? entry.resolution : {};
  const local = isLocalResolution(version, resolution);
  const dev =
    major === "6" ? entry.dev === true : names.development.has(name) && !names.runtime.has(name);
  return [
    {
      name,
      version,
      integrity: sha512IntegrityOf(resolution.integrity),
      source: local ? "local" : "registry",
      developmentOnly: dev,
    },
  ];
}

/** The `@agboss/*` packages of a pnpm lockfile's text; undefined when its version is not 6 or 9. */
export function pnpmLockPackages(text: string): readonly LockedPackage[] | undefined {
  const parsed: unknown = parse(text);
  if (!isRecord(parsed)) return undefined;
  const declared = parsed.lockfileVersion;
  const major =
    typeof declared === "string" || typeof declared === "number"
      ? String(declared).split(".")[0]
      : undefined;
  if (major !== "6" && major !== "9") return undefined;
  const names = importerNames(parsed.importers);
  const table = isRecord(parsed.packages) ? parsed.packages : {};
  const locked = Object.entries(table).flatMap(([key, entry]) =>
    lockedOf(key, entry, major, names),
  );
  // a link is the project's own code whatever else of that name the lockfile holds: only a local copy already reported covers it
  const haveLocal = new Set(locked.filter((one) => one.source === "local").map((one) => one.name));
  const links = [...new Set(linkedNames(parsed.importers))].filter((name) => !haveLocal.has(name));
  const aliases = [...new Set(aliasedNames(parsed.importers))];
  return [
    ...locked.filter((one) => !aliases.includes(one.name)),
    ...aliases.map((name): LockedPackage => ({
      name,
      version: "",
      integrity: undefined,
      source: "alias",
      developmentOnly: false,
    })),
    ...links.map((name): LockedPackage => ({
      name,
      version: "",
      integrity: undefined,
      source: "local",
      developmentOnly: false,
    })),
  ];
}
