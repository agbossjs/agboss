/**
 * The `@agboss/*` packages a lockfile resolves (#1485): what `gate run` checks against npm's attestations.
 * Every parser of a lockfile format gives this and nothing else, so the verification never sees a format.
 */

/**
 * Where a locked package comes from: a registry tarball, anything else (a workspace, a `file:` or `link:`, a git
 * URL), or a name that is not the package's own — an `npm:` alias that occupies a name of the scope or puts a
 * package of the scope under another name, so what sits at the path is not what the path says.
 */
export type PackageSource = "registry" | "local" | "alias";

/** Whether an `npm:` alias (or an install path) puts `path` where `real` is: either is in the scope and they differ. */
export const isScopeAlias = (path: string, real: string): boolean =>
  path !== real && (path.startsWith("@agboss/") || real.startsWith("@agboss/"));

/** The package an `npm:<name>@<range>` specifier names; undefined for any other specifier. */
export function npmAliasTarget(specifier: string): string | undefined {
  if (!specifier.startsWith("npm:")) return undefined;
  const target = specifier.slice(4);
  const at = target.indexOf("@", 1);
  return at === -1 ? target : target.slice(0, at);
}

/** Whether `value` is a plain object (not null, not a list): what a parsed lockfile or `package.json` is made of. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One `@agboss/*` package at one version, as the lockfile resolves it. */
export interface LockedPackage {
  readonly name: string;
  readonly version: string;
  /** The `sha512-…` integrity the lockfile pins; undefined when it pins none or pins another algorithm. */
  readonly integrity: string | undefined;
  readonly source: PackageSource;
  /**
   * Whether the package is a dependency of development only (it is pruned by `npm ci --omit=dev`): only where
   * the lockfile and `package.json` agree it is; `false` whenever it is ambiguous (decision 74).
   */
  readonly developmentOnly: boolean;
}

/** What a lockfile holds of the scope, or why it cannot be read. */
export type LockfileRead =
  | { readonly kind: "read"; readonly file: string; readonly packages: readonly LockedPackage[] }
  | { readonly kind: "none" }
  | { readonly kind: "unsupported"; readonly file: string; readonly reason: string };

/** The dependency tables of the project's own `package.json`, by role. */
export interface DeclaredDependencies {
  /** `dependencies` and `optionalDependencies`: installed in production. */
  readonly runtime: ReadonlySet<string>;
  readonly development: ReadonlySet<string>;
  /** The version specifier written for each name, whichever table it is in. */
  readonly specifiers: Readonly<Record<string, string>>;
}

/** An `sha512-` SRI as the lockfile pins it; undefined for another algorithm or no value. */
export const sha512IntegrityOf = (value: unknown): string | undefined =>
  typeof value === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/u.test(value) ? value : undefined;

/** Whether a version specifier of `package.json` names no registry version: a path, a workspace, a git or tarball URL. */
export const isLocalSpecifier = (specifier: string): boolean =>
  /^(?:file:|link:|workspace:|portal:|git|github:|https?:|\.{0,2}\/|[\w.-]+\/[\w.-]+$)/u.test(
    specifier,
  );
