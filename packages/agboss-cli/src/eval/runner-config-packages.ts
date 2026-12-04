import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { SurfaceError } from "@agboss/core/internal";
import { aliased, mappedByTsconfig } from "./runner-config-alias.js";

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

/** The installed folder of a package as the config's folder sees it (real path); undefined when there is none. */
function packageFolderOf(config: string, specifier: string): string | undefined {
  const name = packageNameOf(specifier);
  for (let dir = dirname(config); ; dir = dirname(dir)) {
    const folder = join(dir, "node_modules", name);
    if (existsSync(folder)) return realpathSync(folder);
    if (dirname(dir) === dir) return undefined;
  }
}

/** Every file of a folder but nested `node_modules`, as `path\0text` lines in order: refused past `limit` files. */
function folderText(folder: string, limit: number): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.name === "node_modules") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile())
        lines.push(`${relative(folder, path)}\0${readFileSync(path, "latin1")}`);
      if (lines.length > limit)
        throw new SurfaceError({
          path: "runner-config",
          reason: "a package that holds more files than the policy surface digests",
        });
    }
  };
  walk(folder);
  return lines.join("\n");
}

/**
 * What stands for an installed package in the digest: all of its files (its `exports` can name any of them, under
 * `import` or `require` conditions alike), under the package's name, not its place on this machine.
 */
export function packageDigestOf(config: string, specifier: string): string {
  const folder = packageFolderOf(config, specifier);
  if (folder === undefined)
    throw new SurfaceError({
      path: "runner-config",
      reason: `the package "${specifier}" is not installed, so the policy surface cannot digest it`,
    });
  return folderText(folder, 5000);
}
