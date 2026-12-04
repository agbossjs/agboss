import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { listOption, textOption, type CommandContext } from "../cli/context.js";
import { refused } from "./migrate-cases-types.js";

/**
 * The rename map of `agboss eval migrate-cases` (#1031 AC4, Decision 134): `--rename <old=new>` (repeatable, never split at a
 * comma) and `--rename-map <file.json>` (`{ "old": "new" }`), read fail-closed into one map: names that are not empty, no
 * `a=a`, an old name or a new one twice, and no chain (`a→b` and `b→c`): a name moves once.
 */

/** The renames as the person wrote them, old name to new. */
export type Renames = ReadonlyMap<string, string>;

const isTextRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The pairs `--rename-map <file>` holds. */
function pairsOfFile(
  context: CommandContext,
  file: string,
): readonly (readonly [string, string])[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolve(context.io.cwd, file), "utf8"));
  } catch {
    throw refused("eval.migration-invalid", `--rename-map ${file}: not a readable JSON file`);
  }
  if (!isTextRecord(parsed) || !Object.values(parsed).every((one) => typeof one === "string"))
    throw refused(
      "eval.migration-invalid",
      `--rename-map ${file}: expected an object of old names to new names`,
    );
  return Object.entries(parsed) as [string, string][];
}

/** The pairs `--rename old=new` gives. */
function pairsOfFlags(values: readonly string[]): readonly (readonly [string, string])[] {
  return values.map((one) => {
    const at = one.indexOf("=");
    if (at < 0) throw refused("eval.migration-invalid", `--rename ${one}: expected <old>=<new>`);
    return [one.slice(0, at), one.slice(at + 1)] as const;
  });
}

/** A map where no new name is twice and none is also an old one. */
function assertMovesOnce(map: Renames): void {
  const targets = [...map.values()];
  const twice = targets.find((one, at) => targets.indexOf(one) !== at);
  if (twice !== undefined)
    throw refused("eval.migration-invalid", `two names are renamed to ${twice}`);
  const chain = targets.find((one) => map.has(one));
  if (chain !== undefined)
    throw refused(
      "eval.migration-invalid",
      `${chain} is both a new name and an old one: a name moves once`,
    );
}

/** One pair into the map: both names there, not the same, the old one not twice. */
function addPair(map: Map<string, string>, from: string, to: string): void {
  if (from === "" || to === "")
    throw refused("eval.migration-invalid", "a rename names an old and a new name, neither empty");
  if (from === to) throw refused("eval.migration-invalid", `${from} is renamed to itself`);
  if (map.has(from)) throw refused("eval.migration-invalid", `${from} is renamed twice`);
  map.set(from, to);
}

/** The `--rename` values given, whichever way the parser holds them. */
const renameFlagsOf = (context: CommandContext): readonly string[] => [
  ...(textOption(context.values, "rename") === undefined
    ? []
    : [textOption(context.values, "rename") ?? ""]),
  ...listOption(context.values, "rename"),
];

/** Whether a rename is asked for at all. */
export const hasRenameFlags = (context: CommandContext): boolean =>
  renameFlagsOf(context).length > 0 || textOption(context.values, "rename-map") !== undefined;

/** The map the flags make; none when neither flag is given. */
export function renamesOf(context: CommandContext): Renames | undefined {
  const flags = renameFlagsOf(context);
  const file = textOption(context.values, "rename-map");
  if (flags.length === 0 && file === undefined) return undefined;
  const pairs = [
    ...pairsOfFlags([...new Set(flags)]),
    ...(file === undefined ? [] : pairsOfFile(context, file)),
  ];
  const map = new Map<string, string>();
  for (const [from, to] of pairs) addPair(map, from, to);
  assertMovesOnce(map);
  return map;
}
