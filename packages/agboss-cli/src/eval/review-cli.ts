import {
  groupChanges,
  ItemState,
  waitingOf,
  type ChangeGroup,
  type ItemStatus,
  type Waiting,
} from "@agboss/core/internal";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { analyse, describeGroup, NEEDS_SIGNING } from "./approve-analysis.js";
import { draftsOf, limitOf, pageOf, reviewItemsOf } from "./review-list.js";

/**
 * `agboss eval review` (#1467, #870): what waits for a signature, read-only. `approved` is derived from the
 * ledger, never written next to the content; the signature is `eval approve`.
 */

/** The states of every item, counted: the four a reader asks about (draft, approved, stale, retired) and the rest. */
export function statesOf(statuses: readonly ItemStatus[]): Record<string, number> {
  const states: Record<string, number> = {};
  for (const state of Object.values(ItemState))
    states[state] = statuses.filter((one) => one.state === state).length;
  return states;
}

/** What waits, one line per distinct change with its first items. */
function printWaiting(
  context: CommandContext,
  waiting: readonly Waiting[],
  groups: readonly ChangeGroup[],
  since: string | undefined,
): void {
  if (waiting.length === 0) {
    context.say("nothing waits for a signature");
    return;
  }
  context.say(
    `${String(waiting.length)} items wait for a signature${since === undefined ? "" : `, the oldest since ${since}`}:`,
  );
  for (const group of groups) {
    context.say(`  ${describeGroup(group)}`);
    for (const id of group.itemIds.slice(0, 5)) context.say(`    ${id}`);
    if (group.itemIds.length > 5) context.say(`    … and ${String(group.itemIds.length - 5)} more`);
  }
}

/**
 * `agboss eval review [--suite <name>] [--list] [--limit <n>] [--cursor <id>] [--json]`: what waits for a
 * signature, each distinct change once with its count. `--list` is the read-only structured view for a chat
 * or an IDE (the items, one page, and the command that signs each); without it the review is for a person at
 * a terminal, and a shell with none is refused at once instead of left to hang (#870).
 */
export async function evalReviewCommand(context: CommandContext): Promise<CommandOutcome> {
  if (textOption(context.values, "judge") !== undefined)
    return (await import("./judge-fixtures-cli.js")).reviewJudgeCommand(context);
  const isList = flagOption(context.values, "list");
  if (!isList && context.io.stdinIsTTY !== true)
    throw usageError(
      "eval review",
      "usage.tty-required",
      "eval review is for a person at a terminal: agboss eval review --list --json is the read-only view for a script or an agent",
    );
  const limit = limitOf(textOption(context.values, "limit"));
  const found = await analyse(context, "eval review", { withSourceProblems: false });
  const waiting = waitingOf(found.statuses, found.surfaces);
  const groups = groupChanges(waiting);
  const since = waiting.flatMap((one) => one.since ?? []).sort()[0];
  if (found.trust.registry === undefined) context.warn(NEEDS_SIGNING);
  printWaiting(context, waiting, groups, since);
  const drafts = draftsOf(found.suiteFiles);
  for (const listing of drafts)
    context.say(
      `${listing.file}: ${String(listing.drafts)} drafts (gate nothing), ${String(listing.unresolved)} unresolved${listing.problem === undefined ? "" : ` — ${listing.problem}`}`,
    );
  const suite = textOption(context.values, "suite");
  const page = pageOf(
    reviewItemsOf(found.statuses, found, groups, suite),
    limit,
    textOption(context.values, "cursor"),
  );
  return {
    result: {
      waiting: waiting.length,
      since: since ?? null,
      groups,
      states: statesOf(found.statuses),
      signingInitialized: found.trust.registry !== undefined,
      ...(isList
        ? {
            items: page.items,
            totalCount: page.totalCount,
            truncated: page.truncated,
            ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
            drafts,
          }
        : {}),
    },
  };
}
