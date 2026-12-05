import { listOption, textOption, type CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import type { Analysis } from "./approve-analysis.js";

/**
 * The items `eval approve` and `eval deprecate` are told to act on (#870): `--item <id,…>` as the
 * ledger names them (every one repeatable, and a comma list too), `--case <name,…>` (a case of `--suite`, or `<suite>/<case>`) and `--judge <name,…>` (`eval deprecate` only: on `eval approve` `--judge` is the Judge Gate's fixtures, #871).
 * Never an "all": a signature names what it covers. A name no item has is a usage error, not a skip.
 */

/** The values of a repeatable flag, each also a comma list (`--case a,b --case c`), in order. */
export const listFlag = (context: CommandContext, name: string): readonly string[] => {
  const given = textOption(context.values, name);
  return [...(given === undefined ? [] : [given]), ...listOption(context.values, name)].flatMap(
    (one) => one.split(",").filter((part) => part !== ""),
  );
};

/** The item id a case name stands for: `<suite>/<case>` as written, or `<case>` in `--suite`, or the one suite that has it. */
function caseIdOf(
  name: string,
  suite: string | undefined,
  known: ReadonlySet<string>,
  command: string,
): string {
  if (name.includes("/")) return `case:${name}`;
  if (suite !== undefined) return `case:${suite}/${name}`;
  const holders = [...known].filter((id) => id.startsWith("case:") && id.endsWith(`/${name}`));
  if (holders.length > 1)
    throw usageError(
      command,
      "usage.option-value",
      `case "${name}" is in more than one suite (${holders.join(", ")}): name --suite or write <suite>/<case>`,
    );
  return holders[0] ?? `case:${name}`;
}

/** The cases (of `suite`, else of every suite) in the cohort a tag names: `refund` is `tag:refund`, `region:eu` as written; a tag no case carries is a usage error. */
function casesWithTags(
  tags: readonly string[],
  found: Analysis,
  suite: string | undefined,
  command: string,
): readonly string[] {
  return tags.flatMap((tag) => {
    const cohort = /^[A-Za-z][\w-]*:[^\s]+$/u.test(tag) ? tag : `tag:${tag}`;
    const ids = [...found.cohorts]
      .filter(
        ([id, of]) =>
          of.includes(cohort) && (suite === undefined || id.startsWith(`case:${suite}/`)),
      )
      .map(([id]) => id);
    if (ids.length === 0)
      throw usageError(command, "usage.option-value", `no case carries the tag ${cohort}`);
    return ids;
  });
}

/** The ids the flags name, or none when no flag names an item; an id that is no item of the project fails closed. */
export function itemIdsOf(
  context: CommandContext,
  found: Analysis,
  command: string,
): readonly string[] | undefined {
  const items = listFlag(context, "item");
  const cases = listFlag(context, "case");
  const judges = listFlag(context, "judge");
  const tags = listFlag(context, "tag");
  if (items.length + cases.length + judges.length + tags.length === 0) return undefined;
  const known = new Set([...found.surfaces.keys(), ...found.statuses.map((one) => one.itemId)]);
  const suite = textOption(context.values, "suite");
  const ids = [
    ...items,
    ...cases.map((name) => caseIdOf(name, suite, known, command)),
    ...judges.map((name) => `judge:${name}`),
    ...casesWithTags(tags, found, suite, command),
  ];
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0)
    throw usageError(
      command,
      "usage.option-value",
      `no such item: ${unknown.join(", ")} (agboss eval review --list --json shows the ids)`,
    );
  return [...new Set(ids)];
}
