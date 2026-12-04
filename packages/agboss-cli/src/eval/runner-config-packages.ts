import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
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

/**
 * A bare specifier resolves as Node does: the project's own name (a self-reference through `exports`) and a package
 * whose real path is inside the repository (a workspace link) are project code, which a package name hides: refused,
 * to be imported by a relative path. Only a package that lands outside the repository, or is not installed, is external.
 * The framework's own `@agboss/core` presets are the one exception: they are the policy's implementation.
 */
export function bareOk(root: string, config: string, specifier: string): void {
  const name = packageNameOf(specifier);
  if (name === "@agboss/core") return;
  const refuse = (why: string): never => {
    throw new SurfaceError({
      path: "runner-config",
      reason: `${relative(dirname(config), config)}: the package "${specifier}" ${why}: import it by a relative path, so the policy surface can follow it`,
    });
  };
  if (ownNameOf(root, dirname(config)) === name) refuse("is the project itself (a self-reference)");
  const top = repositoryTopOf(root);
  for (let dir = dirname(config); ; dir = dirname(dir)) {
    const link = join(dir, "node_modules", name);
    if (existsSync(link)) {
      const real = realpathSync(link);
      const inside = relative(top, real);
      if (
        !inside.startsWith("..") &&
        !isAbsolute(inside) &&
        !real.split(sep).includes("node_modules")
      )
        refuse(`resolves to ${inside}, inside the repository`);
      return;
    }
    if (dirname(dir) === dir) return;
  }
}
