import { isAbsolute, resolve } from "node:path";
import { isInside, realOf } from "../refactor/inside.js";
import type { ToolEntry } from "./tool-schemas.js";

/**
 * What a tool call may reach (#1625): the server's root, and nothing above or beside it. The call's `cwd`, every
 * path option and every positional that is a path are resolved (symlinks too) and must lie inside the root;
 * anything else is refused before the command runs (fail closed).
 */

/** The server's root as a real path: what the checks compare with. */
export const realRoot = realOf;

/** An option whose value names a file or folder: its placeholder says so (`<path>`, `<dir>`, `<file>`). */
function isPathOption(value: string | undefined): boolean {
  return /path|dir|file/i.test(String(value));
}

/** A positional that can only be a path outside the root: absolute, in a home folder, or climbing with `..`. */
function reachesOut(text: string): boolean {
  return isAbsolute(text) || text.startsWith("~") || text.split(/[\\/]/).includes("..");
}

/** The cwd of a call, or `undefined` when it is outside the root. */
export function confinedCwd(root: string, base: string, given: unknown): string | undefined {
  const cwd = typeof given === "string" ? resolve(base, given) : base;
  return isInside(root, cwd) ? cwd : undefined;
}

/** The values of an option as given: one, or a list. */
function valuesOf(given: unknown): readonly string[] {
  return (Array.isArray(given) ? given : [given]).filter(
    (one): one is string => typeof one === "string",
  );
}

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
    .filter((one) => reachesOut(one) || !isInside(root, resolve(cwd, one)))
    .map((one) => `args: ${one} is a path outside the server's folder`);
  return [...options, ...positionals];
}
