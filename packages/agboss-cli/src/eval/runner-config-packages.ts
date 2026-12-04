import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { SurfaceError } from "@agboss/core/internal";

/** Where the packages a runner config imports resolve to: outside the repository, or project code hidden by a name. */

/** The package a bare specifier names (`@scope/pkg/sub` → `@scope/pkg`). */
const packageNameOf = (specifier: string): string =>
  specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : (specifier.split("/")[0] ?? "");

/** The top of the repository `root` is in: the folder with a `.git`, else `root`. */
function repositoryTopOf(root: string): string {
  const start = realpathSync(root);
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

/** The `name` of the nearest `package.json` from a folder up to the root: the package a self-reference names. */
function ownNameOf(root: string, from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const file = join(dir, "package.json");
    if (existsSync(file)) return (JSON.parse(readFileSync(file, "utf8")) as { name?: string }).name;
    if (dir === root || dirname(dir) === dir) return undefined;
  }
}

/** Whether git tracks anything at `path` (a file, or a file under a folder), or cannot say: then it counts as tracked. A folder with no repository tracks nothing. */
function tracked(top: string, path: string): boolean {
  if (!existsSync(join(top, ".git"))) return false;
  const found = spawnSync("git", ["ls-files", "--", path], { cwd: top, encoding: "utf8" });
  return found.status !== 0 || found.stdout.trim() !== "";
}

/** The folder of the `@agboss/core` this CLI runs with: the one framework a config may take presets from. */
function frameworkInstallOf(): string | undefined {
  try {
    for (
      let dir = dirname(fileURLToPath(import.meta.resolve("@agboss/core")));
      ;
      dir = dirname(dir)
    ) {
      const file = join(dir, "package.json");
      if (
        existsSync(file) &&
        (JSON.parse(readFileSync(file, "utf8")) as { name?: string }).name === "@agboss/core"
      )
        return realpathSync(dir);
      if (dirname(dir) === dir) return undefined;
    }
  } catch {
    return undefined;
  }
}

/**
 * Whether a package folder (`link`, the real path `real`) is project code: inside the repository and either tracked by
 * git (a committed `node_modules/x` too) or not under an installed `node_modules` at all (a workspace link). The
 * framework's own install is the exception: the policy's implementation, wherever it is.
 */
function isProjectCode(top: string, link: string, real: string, name: string): boolean {
  const inside = relative(top, real);
  if (inside.startsWith("..") || isAbsolute(inside)) return false;
  if (name === "@agboss/core" && real === frameworkInstallOf()) return false;
  return (
    tracked(top, inside) ||
    tracked(top, relative(top, link)) ||
    !real.split(sep).includes("node_modules")
  );
}

/** The keys an `alias` declares: the names of an object, or the `find` of each entry of a list. */
export function aliasKeysOf(node: ts.Expression, into: string[]): void {
  const nameOf = (name: ts.PropertyName): string | undefined =>
    ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
  const found = (entry: ts.ObjectLiteralElementLike): string | undefined => {
    if (!ts.isPropertyAssignment(entry) || nameOf(entry.name) !== "find") return undefined;
    const value = entry.initializer;
    return ts.isStringLiteralLike(value) || ts.isRegularExpressionLiteral(value)
      ? value.text
      : undefined;
  };
  if (ts.isObjectLiteralExpression(node))
    into.push(
      ...node.properties.flatMap((entry) =>
        ts.isPropertyAssignment(entry) ? (nameOf(entry.name) ?? []) : [],
      ),
    );
  else if (ts.isArrayLiteralExpression(node))
    for (const element of node.elements)
      if (ts.isObjectLiteralExpression(element))
        into.push(...element.properties.flatMap((entry) => found(entry) ?? []));
}

/** Whether an alias key of the config (a name, or a regular expression as `/source/flags`) maps the specifier. */
function aliased(specifier: string, aliases: readonly string[]): boolean {
  return aliases.some((key) => {
    const match = /^\/(.*)\/([a-z]*)$/s.exec(key);
    if (match === null) return specifier === key || specifier.startsWith(`${key}/`);
    try {
      return new RegExp(match[1] ?? "", match[2]).test(specifier);
    } catch {
      return true;
    }
  });
}

/** Whether the project's tsconfig maps the specifier: a `paths` pattern that matches it, or a file under `baseUrl`. */
function mappedByTsconfig(root: string, specifier: string): boolean {
  const file = join(root, "tsconfig.json");
  if (!existsSync(file)) return false;
  const read = ts.readConfigFile(file, (path) => ts.sys.readFile(path));
  if (read.config === undefined) return true;
  const { paths, baseUrl } = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    root,
    undefined,
    file,
  ).options;
  const matches = (pattern: string): boolean => {
    const star = pattern.indexOf("*");
    return star < 0
      ? pattern === specifier
      : specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1));
  };
  if (Object.keys(paths ?? {}).some(matches)) return true;
  if (baseUrl === undefined) return false;
  const base = join(baseUrl, specifier);
  return [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.json`].some((one) =>
    existsSync(one),
  );
}

/**
 * A bare specifier resolves as Node does: the project's own name (a self-reference through `exports`) and a package
 * that is project code (a workspace link, a committed `node_modules` folder, a package of the same name as the
 * framework's that is not the framework) are hidden by a package name: refused, to be imported by a relative path.
 * Only a package that lands outside the repository, or is an untracked install, is external: a name that resolves to nothing, or that the tsconfig or the config's own `alias` maps, is refused.
 */
export function bareOk(
  root: string,
  config: string,
  specifier: string,
  aliases: readonly string[],
): void {
  const name = packageNameOf(specifier);
  const refuse = (why: string): never => {
    throw new SurfaceError({
      path: "runner-config",
      reason: `${relative(dirname(config), config)}: the package "${specifier}" ${why}: import it by a relative path, so the policy surface can follow it`,
    });
  };
  if (ownNameOf(root, dirname(config)) === name) refuse("is the project itself (a self-reference)");
  if (aliased(specifier, aliases)) refuse("is mapped by an `alias` of the config");
  if (mappedByTsconfig(root, specifier)) refuse("is mapped by the tsconfig's `paths` or `baseUrl`");
  const top = repositoryTopOf(root);
  for (let dir = dirname(config); ; dir = dirname(dir)) {
    const link = join(realpathSync(dir), "node_modules", name);
    if (existsSync(link)) {
      const real = realpathSync(link);
      if (isProjectCode(top, link, real, name))
        refuse(`resolves to ${relative(top, real)}, project code inside the repository`);
      return;
    }
    if (dirname(dir) === dir) refuse("is not installed (nothing to resolve it to)");
  }
}

/** The file that stands for an installed package in the digest: its entry as Node resolves it, else its `package.json`, else its folder's `package.json` found by walking. */
export function packageEntryOf(config: string, specifier: string): string {
  const from = createRequire(config);
  const name = packageNameOf(specifier);
  for (const target of [specifier, `${name}/package.json`]) {
    try {
      return realpathSync(from.resolve(target));
    } catch {
      // the next way
    }
  }
  for (let dir = dirname(config); ; dir = dirname(dir)) {
    const file = join(dir, "node_modules", name, "package.json");
    if (existsSync(file)) return realpathSync(file);
    if (dirname(dir) === dir)
      throw new SurfaceError({
        path: "runner-config",
        reason: `the package "${specifier}" has no entry or package.json the policy surface can digest`,
      });
  }
}
