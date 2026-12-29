import { isAbsolute, resolve } from "node:path";
import { isInside, realOf } from "../refactor/inside.js";
import type { OptionSpec } from "../cli/options.js";
import type { ToolEntry } from "./tool-schemas.js";

/**
 * What a tool call may reach (#1625): the server's root, and nothing above or beside it. The call's `cwd`, every
 * path option and every positional that is a path are resolved (symlinks too) and must lie inside the root;
 * anything else is refused before the command runs (fail closed).
 */

/** The server's root as a real path: what the checks compare with. */
export const realRoot = realOf;

/** The placeholders of the values that name no file or folder, each looked at. */
const NO_PATH: ReadonlySet<string | undefined> = new Set([
  ...[
    "<name>",
    "<name,…>",
    "<old=new>",
    "<list>",
    "<base,cand1[,cand2…]>",
    "<A>",
    "<B>",
    "<suite>",
  ],
  ...[
    "<id>",
    "<id|json>",
    "<id,…>",
    "<ids>",
    "<ownerId>",
    "<orgId>",
    "<pauseId>",
    "<executionId>",
    "<experimentId>",
  ],
  ...["<buildId>", "<current|id|all>", "<uid>", "<actor>", "<assignee>", "<selector>", "<cursor>"],
  ...["<c>", "<json>", "<text>", "<label>", "<tag>", "<class>", "<cmd>", "<url>", "<Header-Name>"],
  ...["<ref>", "[<base-ref>]", "N", "<N>", "<n>", "<k>", "<seq>", "<usd>", "<rate>", "<mb>"],
  ...["<0..1>", "<-1..1>", "<ms>", "<seconds>", "<duration>", "<date>", "<ISO>", "<ISO date>"],
  "<ISO|duration>",
]);

/** Whether an option's value names a file or folder. A placeholder nobody has looked at does: a path that is not checked is worse than a word that is. */
export const namesPath = ({ type, value, choices }: OptionSpec): boolean =>
  type === "string" && choices === undefined && !NO_PATH.has(value);

/**
 * The path in an option's value: all of it, what follows the first `=` of `<name>=<file>`, or what `<name>=@<file>`
 * names (`<name>=<json>` names none).
 */
function pathIn(value: string, placeholder: string | undefined): readonly string[] {
  // with no `=` the slice starts at 0: the whole value is checked
  if (placeholder?.includes("=file") === true) return [value.slice(value.indexOf("=") + 1)];
  if (placeholder?.includes("=json|@file") !== true) return [value];
  const at = value.indexOf("=@");
  return at !== -1 && at === value.indexOf("=") ? [value.slice(at + 2)] : [];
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
  const options = entry.spec.options.filter(namesPath).flatMap((option) =>
    valuesOf(args[option.name])
      .filter((value) =>
        pathIn(value, option.value).some((path) => !isInside(root, resolve(cwd, path))),
      )
      .map((value) => `${option.name}: ${value} is outside the server's folder`),
  );
  const positionals = valuesOf(args.args)
    .filter((one) => reachesOut(one) || !isInside(root, resolve(cwd, one)))
    .map((one) => `args: ${one} is a path outside the server's folder`);
  return [...options, ...positionals];
}
