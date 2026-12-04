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

const NAMED = /^(@[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*|[a-z0-9][\w.-]*)@[^(]/u;

/** The name an importer's entry really installs: an `npm:` specifier, or a `<name>@<version>` resolution of another name. */
function installedNameOf(entry: unknown): string | undefined {
  if (!isRecord(entry)) return undefined;
  const target = typeof entry.specifier === "string" ? npmAliasTarget(entry.specifier) : undefined;
  if (target !== undefined) return target;
  // `<name>@<version>`, the name with its scope; a registry version is no name, and what follows `(` is peers
  const named = typeof entry.version === "string" ? NAMED.exec(entry.version) : null;
  return named?.[1];
}

/** The names an importer lists under a name that is not the package's own, where either is in the scope. */
const aliasedNames = (importers: unknown): string[] =>
  FIELDS.flatMap((field) => entriesOf(importers, field))
    .filter(([name, entry]) => {
      const real = installedNameOf(entry);
      return real !== undefined && isScopeAlias(name, real);
    })
    .map(([name, entry]) =>
      name.startsWith("@agboss/") ? name : (installedNameOf(entry) ?? name),
    );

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
