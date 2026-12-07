import type { Renames } from "./migrate-cases-renames.js";

/**
 * What a node rename changes in the files that name a node (#1031 AC4, Decision 134, case A: the node's name is not a
 * ledger item's id): a baseline's per-case `nodes` and `branches` (`<router>><target>`), a model cassette's
 * `component` and `<kind>:<component>` key. Pure functions on parsed JSON: nothing here reads or writes a file.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const renamed = (renames: Renames, name: string): string => renames.get(name) ?? name;

/** `<router>><target>` with each side renamed. */
const branchOf = (renames: Renames, branch: string): string =>
  branch
    .split(">")
    .map((part) => renamed(renames, part))
    .join(">");

/** The nodes of a baseline's case renamed, and how many moved. */
function nodesRenamed(one: Record<string, unknown>, renames: Renames): number {
  if (!isRecord(one.nodes)) return 0;
  const entries = Object.entries(one.nodes);
  const moved = entries.filter(([name]) => renames.has(name)).length;
  if (moved > 0)
    one.nodes = Object.fromEntries(
      entries.map(([name, figures]) => [renamed(renames, name), figures]),
    );
  return moved;
}

/** The branches of a baseline's case renamed (and sorted again), and how many moved. */
function branchesRenamed(one: Record<string, unknown>, renames: Renames): number {
  if (!Array.isArray(one.branches)) return 0;
  const before = one.branches as string[];
  const after = before.map((branch) => branchOf(renames, branch));
  const moved = after.filter((branch, at) => branch !== before[at]).length;
  if (moved > 0) one.branches = [...after].sort();
  return moved;
}

/** The cases of every section of a parsed baseline. */
function casesOfBaseline(parsed: unknown): Record<string, unknown>[] {
  if (!isRecord(parsed) || !isRecord(parsed.sections)) return [];
  return Object.values(parsed.sections)
    .flatMap((section) =>
      isRecord(section) && Array.isArray(section.cases) ? (section.cases as unknown[]) : [],
    )
    .filter(isRecord);
}

const resultOf = (
  text: string,
  parsed: unknown,
  changes: number,
): { readonly text: string; readonly changes: number } => ({
  text: changes === 0 ? text : `${JSON.stringify(parsed, null, 2)}\n`,
  changes,
});

/** A baseline's text with its nodes renamed, and how many names moved; the text unchanged when none. */
export function baselineRenamed(
  text: string,
  renames: Renames,
): { readonly text: string; readonly changes: number } {
  const parsed: unknown = JSON.parse(text);
  const changes = casesOfBaseline(parsed).reduce(
    (sum, one) => sum + nodesRenamed(one, renames) + branchesRenamed(one, renames),
    0,
  );
  return resultOf(text, parsed, changes);
}

/** One interaction of a model cassette with its component renamed; whether it moved. */
function interactionRenamed(one: Record<string, unknown>, renames: Renames): boolean {
  const component = typeof one.component === "string" ? renames.get(one.component) : undefined;
  if (component !== undefined) one.component = component;
  const at = typeof one.key === "string" ? one.key.indexOf(":") : -1;
  const keyed =
    typeof one.key === "string" && at >= 0 ? renames.get(one.key.slice(at + 1)) : undefined;
  if (typeof one.key === "string" && keyed !== undefined)
    one.key = `${one.key.slice(0, at + 1)}${keyed}`;
  return component !== undefined || keyed !== undefined;
}

/** A model cassette's text with its components renamed, and how many interactions moved. */
export function cassetteRenamed(
  text: string,
  renames: Renames,
): { readonly text: string; readonly changes: number } {
  const parsed: unknown = JSON.parse(text);
  const interactions =
    isRecord(parsed) && Array.isArray(parsed.interactions) ? parsed.interactions : [];
  const changes = interactions
    .filter(isRecord)
    .filter((one) => interactionRenamed(one, renames)).length;
  return resultOf(text, parsed, changes);
}

/** The `suite` of a parsed baseline moved to its new name; whether it moved. */
function suiteFieldRenamed(parsed: unknown, renames: Renames): number {
  if (!isRecord(parsed) || typeof parsed.suite !== "string") return 0;
  const to = renames.get(parsed.suite);
  if (to === undefined) return 0;
  parsed.suite = to;
  return 1;
}

/** The ids of a section's `surfaces` of one kind of item renamed, and how many moved. */
function surfacesRenamed(section: unknown, renames: Renames, prefix: string): number {
  if (!isRecord(section) || !isRecord(section.surfaces)) return 0;
  const entries = Object.entries(section.surfaces);
  const own = (id: string): boolean =>
    id.startsWith(prefix) && renames.has(id.slice(prefix.length));
  const moved = entries.filter(([id]) => own(id)).length;
  if (moved > 0)
    section.surfaces = Object.fromEntries(
      entries.map(([id, hash]) => [
        id.startsWith(prefix) ? `${prefix}${renamed(renames, id.slice(prefix.length))}` : id,
        hash,
      ]),
    );
  return moved;
}

/** A baseline's text with a suite's or a judge's name moved: its `suite` and the ids of its `surfaces`. */
export function baselineIdsRenamed(
  text: string,
  renames: Renames,
  kind: "suite" | "judge",
): { readonly text: string; readonly changes: number } {
  const parsed: unknown = JSON.parse(text);
  const prefix = kind === "suite" ? "suite-policy:" : "judge:";
  const sections =
    isRecord(parsed) && isRecord(parsed.sections) ? Object.values(parsed.sections) : [];
  const changes =
    (kind === "suite" ? suiteFieldRenamed(parsed, renames) : 0) +
    sections.reduce<number>((sum, section) => sum + surfacesRenamed(section, renames, prefix), 0);
  return resultOf(text, parsed, changes);
}
