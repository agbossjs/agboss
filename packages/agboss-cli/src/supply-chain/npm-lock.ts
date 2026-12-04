import {
  isScopeAlias,
  sha512IntegrityOf,
  type LockedPackage,
  type PackageSource,
} from "./lockfile-types.js";

/**
 * `package-lock.json` of lockfile version 2 or 3 (#1485): the `packages` table, keyed by install path. An entry
 * is a registry package when it was resolved from an http(s) tarball and a link or a path when it was not. The
 * `dev` flag npm writes says the package is reached by development dependencies only; a name that appears
 * under several paths is development-only when every copy is.
 */

const SCOPE = "@agboss/";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A copy of a package in the tree. */
interface Copy {
  readonly name: string;
  readonly version: string;
  readonly integrity: string | undefined;
  readonly source: PackageSource;
  readonly dev: boolean;
}

/** Where an entry comes from: an alias, a link or a path, or an http(s) tarball. */
function sourceOf(entry: Record<string, unknown>, alias: boolean): PackageSource {
  if (alias) return "alias";
  const resolved = typeof entry.resolved === "string" ? entry.resolved : "";
  return entry.link === true || !/^https?:\/\//u.test(resolved) ? "local" : "registry";
}

/** A copy of a package at the install path `key`, which says its name as much as the entry does. */
function copyOf(key: string, entry: Record<string, unknown>): Copy | undefined {
  const path = key.split("node_modules/").pop() ?? "";
  const real = typeof entry.name === "string" ? entry.name : path;
  if (!path.startsWith(SCOPE) && !real.startsWith(SCOPE)) return undefined;
  const name = path.startsWith(SCOPE) ? path : real;
  return {
    name,
    source: sourceOf(entry, isScopeAlias(path, real)),
    version: typeof entry.version === "string" ? entry.version : "",
    integrity: sha512IntegrityOf(entry.integrity),
    dev: entry.dev === true,
  };
}

/** The `@agboss/*` copies of a parsed `package-lock.json`; undefined when its `lockfileVersion` is not 2 or 3. */
export function npmLockPackages(parsed: unknown): readonly LockedPackage[] | undefined {
  if (!isRecord(parsed) || (parsed.lockfileVersion !== 2 && parsed.lockfileVersion !== 3))
    return undefined;
  const table = isRecord(parsed.packages) ? parsed.packages : {};
  const copies = Object.entries(table).flatMap(([key, entry]) => {
    const copy = isRecord(entry) && key.includes("node_modules/") ? copyOf(key, entry) : undefined;
    return copy === undefined ? [] : [copy];
  });
  const groups = new Map<string, Copy[]>();
  for (const copy of copies) {
    const id = `${copy.name}@${copy.version}@${copy.source}`;
    groups.set(id, [...(groups.get(id) ?? []), copy]);
  }
  return [...groups.values()].map((group): LockedPackage => {
    const [first] = group as [Copy, ...Copy[]];
    return {
      name: first.name,
      version: first.version,
      integrity: group.every((one) => one.integrity === first.integrity)
        ? first.integrity
        : undefined,
      source: first.source,
      developmentOnly: group.every((one) => one.dev),
    };
  });
}
