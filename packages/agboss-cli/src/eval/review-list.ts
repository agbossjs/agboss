import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { waitingOf, type ChangeGroup, type ItemStatus, type Waiting } from "@agboss/core/internal";
import { blank, commandLineOf } from "../cli/command-line.js";
import { usageError } from "../cli/errors.js";
import type { Analysis } from "./approve-analysis.js";

/**
 * `agboss eval review --list --json` (#870, #1467): what waits for a signature as structured data an
 * agent in a chat or an IDE can read — read-only, nothing is signed. Each waiting item says its state
 * (draft, stale, forked, orphaned), since when, which parts of its surface changed since its last approval
 * and the exact command a person signs it with. The drafts files `eval seed` wrote are listed beside:
 * a draft there gates nothing and is not an item of the ledger until it is a written case.
 */

/** The page size when `--limit` is absent: an agent's context window is the scarce thing. */
export const DEFAULT_LIMIT = 50;

/** One item that waits, for a reader that cannot see the terminal. */
export interface ReviewItem {
  readonly itemId: string;
  readonly itemKind: string;
  readonly state: string;
  /** When its last approval was made; none for a draft. */
  readonly since: string | null;
  /** The parts of its surface that changed since the approval; `["(new)"]` for a draft, `["(removed)"]` for a removed item. */
  readonly changed: readonly string[];
  /** What a person runs to sign it. */
  readonly signWith: string;
}

/** A drafts file beside a suite. */
export interface DraftsListing {
  readonly suite: string;
  readonly file: string;
  readonly drafts: number;
  /** The drafts that still need an input before they can be a case. */
  readonly needInput: number;
  readonly unresolved: number;
  /** Why the file was not read; the other fields are zero then. */
  readonly problem?: string;
  readonly next: string;
}

const NEXT_STEP =
  "a draft gates nothing: copy the ones you mean into the suite's cases with their expectation, then `agboss eval approve` signs them";

/** The drafts file of each suite that has one; a file that is not a drafts file is listed with its problem, never skipped. */
export function draftsOf(suiteFiles: ReadonlyMap<string, string>): readonly DraftsListing[] {
  const listed: DraftsListing[] = [];
  for (const suite of [...suiteFiles.keys()].sort()) {
    const path = join(dirname(String(suiteFiles.get(suite))), `${suite}.eval-drafts.json`);
    if (!existsSync(path)) continue;
    const base = { suite, file: path, next: NEXT_STEP };
    try {
      // Stryker disable next-line StringLiteral: with no encoding the file is read as bytes, and `JSON.parse` takes their UTF-8 text: the same text
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      const list =
        (parsed as { kind?: unknown; drafts?: unknown; unresolved?: unknown } | null) ?? {};
      if (
        list.kind !== "agboss.eval-drafts" ||
        !Array.isArray(list.drafts) ||
        !Array.isArray(list.unresolved)
      )
        throw new Error("not a drafts file (kind agboss.eval-drafts)");
      const drafts = list.drafts as readonly { needs?: unknown }[];
      listed.push({
        ...base,
        drafts: drafts.length,
        needInput: drafts.filter((one) => Array.isArray(one.needs) && one.needs.length > 0).length,
        unresolved: list.unresolved.length,
      });
    } catch (error) {
      listed.push({
        ...base,
        drafts: 0,
        needInput: 0,
        unresolved: 0,
        // the reader's own error, or the one thrown above: an Error either way
        problem: (error as Error).message,
      });
    }
  }
  return listed;
}

/** The command that signs one item. */
const signWith = (itemId: string, suite: string | undefined): string =>
  commandLineOf("eval approve", [
    ["item", itemId],
    ["suite", suite],
    ["key", blank("<your key>")],
  ]);

function changedOf(one: Waiting, groups: readonly ChangeGroup[]): readonly string[] {
  return groups.find((group) => group.itemIds.includes(one.itemId))?.parts ?? ["(unknown)"];
}

/** The waiting items, in id order. */
export function reviewItemsOf(
  statuses: readonly ItemStatus[],
  found: Analysis,
  groups: readonly ChangeGroup[],
  suite: string | undefined,
): readonly ReviewItem[] {
  return waitingOf(statuses, found.surfaces)
    .map((one) => ({
      itemId: one.itemId,
      itemKind: one.itemKind,
      state: one.state,
      since: one.since ?? null,
      changed: changedOf(one, groups),
      signWith: signWith(one.itemId, suite),
    }))
    .sort((a, b) => (a.itemId < b.itemId ? -1 : 1));
}

/**
 * One page: the items after `cursor` (the last id of the page before), at most `limit`. `totalCount` is every
 * waiting item, `truncated` says more follow, and `nextCursor` is what to pass back as `--cursor` (#1494): the last id of
 * the page, none where nothing follows — and none for a page of no items (a limit of 0), which has no id to go on from.
 */
export function pageOf(
  items: readonly ReviewItem[],
  limit: number,
  cursor: string | undefined,
): {
  readonly items: readonly ReviewItem[];
  readonly totalCount: number;
  readonly truncated: boolean;
  readonly nextCursor?: string | undefined;
} {
  const rest = cursor === undefined ? items : items.filter((one) => one.itemId > cursor);
  const page = rest.slice(0, limit);
  const isMore = rest.length > limit;
  return {
    items: page,
    totalCount: items.length,
    truncated: isMore,
    nextCursor: isMore ? page.at(-1)?.itemId : undefined,
  };
}

/** `--limit <n>`: a whole number from 1. */
export function limitOf(given: string | undefined): number {
  if (given === undefined) return DEFAULT_LIMIT;
  const limit = Number(given);
  if (Number.isInteger(limit) && limit >= 1) return limit;
  throw usageError(
    "eval review",
    "usage.option-value",
    `option --limit needs a whole number from 1, got "${given}"`,
  );
}
