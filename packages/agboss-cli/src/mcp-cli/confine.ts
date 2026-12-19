import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { ToolEntry } from "./tool-schemas.js";

/**
 * What a tool call may reach (#1625): the server's root, and nothing above or beside it. The call's `cwd`, every
 * path option and every positional that is a path are resolved (symlinks too) and must lie inside the root;
 * anything else is refused before the command runs (fail closed).
 */

/** The real path of `path`, or, when it does not exist yet, of its deepest existing folder plus the rest. */
function realOf(path: string): string {
  const missing: string[] = [];
  let at = resolve(path);
  while (!existsSync(at) && dirname(at) !== at) {
    missing.unshift(at.slice(dirname(at).length + 1));
    at = dirname(at);
  }
  return resolve(realpathSync(at), ...missing);
}

/** Whether `path` is the root or lies under it (`root` is already a real path). */
export function isInside(root: string, path: string): boolean {
  const from = relative(root, realOf(path));
  return from === "" || (!from.split(/[\\/]/).includes("..") && !isAbsolute(from));
}

/** The server's root as a real path: what the checks compare with. */
export const realRoot = (root: string): string => realOf(root);

/** An option whose value names a file or folder: its placeholder says so (`<path>`, `<dir>`, `<file>`). */
const isPathOption = (value: string | undefined): boolean => /path|dir|file/i.test(value ?? "");

/** A positional that can only be a path outside the root: absolute, in a home folder, or climbing with `..`. */
const reachesOut = (text: string): boolean =>
  isAbsolute(text) || text.startsWith("~") || text.split(/[\\/]/).includes("..");

/** A positional that names a file that exists, or is written as a path: it is resolved, symlinks too, and must stay inside. */
const looksLikePath = (text: string, cwd: string): boolean =>
  text.includes("/") || existsSync(resolve(cwd, text));

/** The cwd of a call, or `undefined` when it is outside the root. */
export function confinedCwd(root: string, base: string, given: unknown): string | undefined {
  const cwd = typeof given === "string" ? resolve(base, given) : base;
  return isInside(root, cwd) ? cwd : undefined;
}

/** The values of an option as given: one, or a list. */
const valuesOf = (given: unknown): readonly string[] =>
  (Array.isArray(given) ? given : [given]).filter((one): one is string => typeof one === "string");

/** The arguments of a call that would reach a path outside the root, one line each. */
export function escapes(
  root: string,
  cwd: string,
  entry: ToolEntry,
  args: Readonly<Record<string, unknown>>,
): string[] {
  const options = entry.spec.options
    .filter((option) => isPathOption(option.value))
    .flatMap((option) =>
      valuesOf(args[option.name])
        .filter((value) => !isInside(root, resolve(cwd, value)))
        .map((value) => `${option.name}: ${value} is outside the server's folder`),
    );
  const positionals = valuesOf(args.args)
    .filter(
      (one) => reachesOut(one) || (looksLikePath(one, cwd) && !isInside(root, resolve(cwd, one))),
    )
    .map((one) => `args: ${one} is a path outside the server's folder`);
  return [...options, ...positionals];
}
