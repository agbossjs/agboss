import {
  ChangeKind,
  isInvariantCohort,
  isRetirement,
  ItemState,
  renameMovedWhy,
  type ItemStatus,
  type ItemToSign,
  type VerifiedRecord,
} from "@agboss/core/internal";
import { textOption, type CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import type { Analysis } from "./approve-analysis.js";
import { baseCohortsOf } from "./approve-intent.js";
import { renamesOf } from "./migrate-cases-renames.js";

/**
 * `agboss eval approve --rename <old=new> | --rename-map <file> --reason <why>` (#1031 AC4, decision 134): a suite or a
 * judge renamed in the source moves its signed items to the new ids in ONE batch, one touch: for every old item the ledger
 * holds and the source no longer has, a `rename` record naming the id it became, beside the new item's own record (signed as
 * `structural`, replacing nothing). Nothing is edited in the ledger; the gate (`intentFindings`) holds each rename to
 * the same item — the invariant flag and every cohort kept, no part that says what is right moved.
 */

const COMMAND = "eval approve";

/** What a rename signs: the entries of the old items and the ids of the new items that must be in the same batch. */
export interface RenamePlan {
  readonly entries: readonly ItemToSign[];
  readonly newIds: readonly string[];
  readonly pairs: readonly (readonly [string, string])[];
}

const refuse = (message: string) => usageError(COMMAND, "usage.option-value", message);

/** The item ids a name moves: a suite's policy and every case of it the ledger holds, a judge. */
function idPairsOf(
  found: Analysis,
  from: string,
  to: string,
): readonly (readonly [string, string])[] {
  if (found.surfaces.has(`judge:${to}`)) return [[`judge:${from}`, `judge:${to}`]];
  if (!found.surfaces.has(`suite-policy:${to}`))
    throw refuse(
      `${to} is no suite or judge of the application (a graph node's rename signs nothing: eval migrate-cases moves its data)`,
    );
  const cases = found.statuses
    .map((one) => one.itemId)
    .filter((id) => id.startsWith(`case:${from}/`))
    .map((id) => [id, `case:${to}/${id.slice(`case:${from}/`.length)}`] as const)
    .filter(([, next]) => found.surfaces.has(next));
  return [[`suite-policy:${from}`, `suite-policy:${to}`], ...cases];
}

const liveOf = (status: ItemStatus): readonly VerifiedRecord[] =>
  status.heads.filter((one) => !isRetirement(one.entry.changeKind));

/** The old item's status when it is a signed item the source no longer has; none when nothing signed is there to rename. */
function removedOf(found: Analysis, from: string): ItemStatus | undefined {
  const old = found.statuses.find((one) => one.itemId === from);
  if (old === undefined || liveOf(old).length === 0) return undefined;
  if (old.state !== ItemState.Orphaned)
    throw refuse(
      `${from} is still in the source or is already signed away: only a removed item is renamed`,
    );
  return old;
}

/** Why the new item cannot take the old one's place, none when it can: a new item nobody signed, that moved nothing that says what is right. */
function newItemProblem(
  found: Analysis,
  from: string,
  to: string,
  live: readonly VerifiedRecord[],
) {
  const next = found.statuses.find((one) => one.itemId === to);
  const surface = found.surfaces.get(to);
  if (surface === undefined || next === undefined || next.heads.length > 0)
    return `${to} must be a new item nobody has signed: its record replaces nothing`;
  const cohorts = found.cohorts.get(to);
  const nodes = found.nodes.get(to);
  const why = renameMovedWhy(
    live.map((one) => one.entry),
    {
      itemId: to,
      itemKind: surface.kind,
      parts: surface.parts,
      ...(cohorts === undefined ? {} : { cohorts }),
      ...(nodes === undefined ? {} : { nodes }),
      ...((cohorts ?? []).some(isInvariantCohort) ? { isInvariant: true } : {}),
    },
  );
  return why === undefined
    ? undefined
    : `${from} → ${to}: ${why}; sign the change apart from the rename`;
}

/** What the old item guarded when it was signed, kept on its rename record: the invariant flag and the cohorts. */
function labelsOf(live: readonly VerifiedRecord[]): Pick<ItemToSign, "isInvariant" | "cohorts"> {
  return {
    ...(live.some((one) => one.entry.isInvariant === true) ? { isInvariant: true } : {}),
    ...(live.some((one) => one.entry.cohorts !== undefined)
      ? { cohorts: baseCohortsOf(live) }
      : {}),
    ...(live.some((one) => one.entry.nodes !== undefined)
      ? { nodes: [...new Set(live.flatMap((one) => one.entry.nodes ?? []))].sort() }
      : {}),
  };
}

/** One old item renamed to a new one, or the reason it cannot be. */
function entryOf(
  found: Analysis,
  from: string,
  to: string,
  reason: string,
): ItemToSign | undefined {
  const old = removedOf(found, from);
  if (old === undefined) return undefined;
  const live = liveOf(old);
  const problem = newItemProblem(found, from, to, live);
  if (problem !== undefined) throw refuse(problem);
  const [last] = live;
  return {
    itemId: from,
    itemKind: last?.entry.itemKind ?? "",
    surfaceHash: last?.entry.surfaceHash ?? "",
    ...(last?.entry.parts === undefined ? {} : { parts: last.entry.parts }),
    previous: old.heads,
    changeKind: ChangeKind.Rename,
    renamedTo: to,
    reason,
    ...labelsOf(live),
  };
}

/** The rename the flags ask for; none when they ask for none. */
export function renamePlanOf(context: CommandContext, found: Analysis): RenamePlan | undefined {
  const renames = renamesOf(context);
  if (renames === undefined) return undefined;
  const reason = textOption(context.values, "reason");
  if (reason === undefined || reason.trim() === "")
    throw usageError(COMMAND, "usage.missing-argument", "a rename is signed with --reason <why>");
  const pairs = [...renames].flatMap(([from, to]) => idPairsOf(found, from, to));
  const entries = pairs.flatMap(([from, to]) => entryOf(found, from, to, reason) ?? []);
  if (entries.length === 0)
    throw refuse("no signed item of the old names is waiting to be renamed (agboss eval review)");
  const moved = new Set(entries.map((one) => one.renamedTo));
  return {
    entries,
    pairs: pairs.filter(([, to]) => moved.has(to)),
    newIds: [...moved].flatMap((id) => (id === undefined ? [] : [id])),
  };
}
