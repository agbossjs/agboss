import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { ExecutionLease } from "../infrastructure/execution-lease.repository.js";
import type { LeaseTake } from "./execution-leases.js";
import { keptGivenUpIn, type KeepGivenUp } from "./lease-abandon.js";
import type { TakeoverLimit } from "./takeover-limit.js";
import { deathKindOf, type DeathKind } from "./takeover-owed.js";
import {
  added,
  isAtLimit,
  liftsOf,
  mostTakeovers,
  type TakeoverKeys,
  type TakeoverStreak,
} from "./takeover-streak.js";

/**
 * A process that dies while it reads the tree it took over (#1878): a checkpoint or a child's payload that is too large, a codec that takes
 * the process down. The count at a position (`takeover-limit.ts`) needs that very read, so each take writes down that it is about to read,
 * before anything of the tree is read, and that it has read. A take whose predecessor began to read and never finished is one more death
 * there. The keys name the lease's token, so the takes are a chain and nothing of a living reader is counted; at most two for each takeover.
 * `forgetTree` and an erasure of the tree remove them with its other keys.
 */

/** One take of an execution's lease, as its note names it. */
interface NotedTake {
  readonly tree: ExecutionTree;
  readonly executionId: string;
}

const begunKey = (executionId: string, token: number): string =>
  `@agboss/takeover-reading/${executionId}/${String(token)}`;
const doneKey = (executionId: string, token: number): string =>
  `@agboss/takeover-read/${executionId}/${String(token)}`;

/** What a take wrote down before it read: the token it took over from, the lifts there were, and whether an outage explains that death. */
interface BegunNote {
  readonly after: number;
  readonly lifts: number;
  readonly isSpared: boolean;
}

const noteOf = (value: unknown): BegunNote | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const { after, lifts, isSpared } = value as Partial<Record<keyof BegunNote, unknown>>;
  return typeof after === "number" && typeof lifts === "number"
    ? { after, lifts, isSpared: isSpared === true }
    : undefined;
};

const kindOf = ({ isSpared }: BegunNote): DeathKind => (isSpared ? "spared" : "counted");

/** The note of a take over a dead holder. */
export interface ReadingNote {
  /** The deaths in a row while the tree was read, this one included; `undefined` when the last holder died elsewhere. */
  readonly streak: TakeoverStreak | undefined;
  /** So many of them that the tree is held: nobody reads it any more. */
  readonly isAtLimit: boolean;
  /** The tree is read: a death from now on is of the work, not of the read. */
  read(): Promise<void>;
}

/** The deaths up to `begun`, as far back as each holder died while it read. */
async function streakTo(
  trees: TakeoverKeys,
  { tree, executionId }: NotedTake,
  begun: BegunNote,
  most: number,
): Promise<TakeoverStreak | undefined> {
  let streak = added({ counted: 0, spared: 0 }, kindOf(begun));
  let before: BegunNote | undefined = begun;
  let hasUnread = false;
  while (streak.counted + streak.spared < most) {
    const token: number = before.after;
    before = noteOf(await trees.findByIdInTree(tree, begunKey(executionId, token)));
    if (before?.lifts !== begun.lifts) break;
    if ((await trees.findByIdInTree(tree, doneKey(executionId, token))) !== undefined) break;
    hasUnread = true;
    streak = added(streak, kindOf(before));
  }
  return hasUnread ? streak : undefined;
}

/** Writes down that the holder of `lease` is about to read the tree of `take`; nothing for a lease its last holder gave back. */
export type NoteReading = (
  lease: ExecutionLease,
  take: LeaseTake,
) => Promise<ReadingNote | undefined>;

/** `NoteReading` in the keys of the trees; `undefined` when no limit is set. */
function readingNotesIn(
  trees: TakeoverKeys,
  limit: TakeoverLimit | undefined,
): NoteReading | undefined {
  if (limit === undefined) return undefined;
  return async (lease, take) => {
    const after = lease.takenOverFrom?.token;
    if (after === undefined) return undefined;
    const { tenantId, rootExecutionId: executionId, token } = lease;
    const tree = { tenantId, rootExecutionId: take.rootExecutionId ?? executionId };
    const holder = { tree, executionId, token: after };
    const own = [tree.rootExecutionId, executionId];
    const isSpared = (await deathKindOf(trees, limit, holder, own)) === "spared";
    const begun = { after, lifts: await liftsOf(trees, tree), isSpared };
    await trees.saveIfAbsentInTree(tree, begunKey(executionId, token), begun);
    const streak = await streakTo(trees, { tree, executionId }, begun, mostTakeovers(limit.max));
    return {
      streak,
      isAtLimit: streak !== undefined && isAtLimit(streak, limit.max),
      read: async () => {
        await trees.saveIfAbsentInTree(tree, doneKey(executionId, token), true);
      },
    };
  };
}

/** What a holder writes in the keys of its tree for the count: its word that it lives, and that it reads. */
export const takeoverNotesIn = (
  trees: TakeoverKeys,
  limit: TakeoverLimit | undefined,
): { readonly keepGivenUp: KeepGivenUp; readonly noteReading: NoteReading | undefined } => ({
  keepGivenUp: keptGivenUpIn(trees),
  noteReading: readingNotesIn(trees, limit),
});
