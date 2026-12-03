import { textOption, type CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import type { Analysis } from "./approve-analysis.js";

/**
 * The items `eval approve` and `eval deprecate` are told to act on (#870): `--item <id,…>` as the
 * ledger names them, `--case <name,…>` (a case of `--suite`, or `<suite>/<case>`) and `--judge <name,…>` (`eval deprecate` only: on `eval approve` `--judge` is the Judge Gate's fixtures, #871).
 * Never an "all": a signature names what it covers. A name no item has is a usage error, not a skip.
 */

const listOf = (given: string | undefined): readonly string[] =>
  given?.split(",").filter((one) => one !== "") ?? [];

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

/** The ids the flags name, or none when no flag names an item; an id that is no item of the project fails closed. */
export function itemIdsOf(
  context: CommandContext,
  found: Analysis,
  command: string,
): readonly string[] | undefined {
  const items = listOf(textOption(context.values, "item"));
  const cases = listOf(textOption(context.values, "case"));
  const judges = listOf(textOption(context.values, "judge"));
  if (items.length + cases.length + judges.length === 0) return undefined;
  const known = new Set([...found.surfaces.keys(), ...found.statuses.map((one) => one.itemId)]);
  const suite = textOption(context.values, "suite");
  const ids = [
    ...items,
    ...cases.map((name) => caseIdOf(name, suite, known, command)),
    ...judges.map((name) => `judge:${name}`),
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
