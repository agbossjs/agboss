import type { IsSweepOver } from "../expiry.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { HoldsDataOfEach } from "../tree-data-probe.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { liftedStaleMarks } from "./sqlite-fence-marks.js";
import {
  markedPage,
  positionOf,
  settledPage,
  type MarkedRow,
  type Position,
} from "./sqlite-fence-gc-rows.js";

/**
 * The GC of the trees' fence rows on a SQLite file (#1689, decision C). A fence row (`agboss_tree_fences`) is the locator an
 * erasure by owner or thread finds a tree's rows by, and — for an owner — the threads its trees ran in. It goes only when
 * removing it changes nothing an erasure finds:
 *
 * - its lease ended before the cutoff (`lease_ended_at`, stamped by the sweep that removed the lease row) and no lease row is
 *   back — so no holder or takeover is live, and a late write of the tree meets no lease and is refused; nor has any other
 *   execution of the tree a lease row that is not retired (3): a child on another instance leases by its own id, and its
 *   writes read the marks of this row;
 * - it is neither erased nor held (P9: those stay for good), and no unfinished erasure blocks its keys;
 * - no store holds data of the tree (its root, any of its executions), and — when it carries an owner and a thread — either
 *   another row of the same tenant, owner and thread is left after it goes, or no store holds data of the thread.
 * - no fork that is not erased names it as its source (#1621): an erasure of an older source reaches a younger fork through
 *   the rows between them.
 *
 * The execution ids are never removed. A page of trees is marked, and the questions put together, in one transaction — an
 * execution claimed later is refused its payload writes by the mark. The stores are asked outside it, about the whole page (a
 * store that has to read all it keeps reads it once, after the marks); the removal checks again inside it that
 * the row is still what was looked at (the same `lease_ended_at`, no lease row, not erased, not held, not blocked) and, when
 * the look relied on another row of the thread, that the other row is still there.
 */

/** A page of candidates: marked in one transaction, asked about at once, settled in another. */
const CANDIDATES_PER_READ = 100;

/** Where the last look stopped: the next goes on from there, so rows the look kept never starve the ones behind them. */
export interface FenceGcCursor {
  position?: Position | undefined;
}

/** What the stores answer about the marked page; when a store fails, `lifted` takes every mark of the page away, and the ask fails. */
async function answersOf(
  page: readonly MarkedRow[],
  holdsData: HoldsDataOfEach,
  lifted: () => Promise<unknown>,
): Promise<readonly boolean[]> {
  try {
    return await holdsData(page.map(({ tree }) => tree));
  } catch (error) {
    await lifted();
    throw error;
  }
}

/**
 * The trees whose fence row this ask removed, at most `limit`: page after page until `isOver`, a page
 * that gave nothing, or every candidate was read — the next ask then starts over; one page when no `isOver` is given. The cursor keeps where it stopped, after the last row
 * the stores answered about; a page a store failed on is passed, so the ones behind it have their turn.
 */
export async function deleteCollectableFences(
  connection: SqliteConnection,
  look: {
    readonly cutoff: Date;
    /** The store's time. */
    readonly now: () => Date;
    readonly limit: number;
    readonly holdsData: HoldsDataOfEach;
    readonly isOver?: IsSweepOver | undefined;
    readonly cursor: FenceGcCursor;
  },
): Promise<readonly ExecutionTree[]> {
  const { cursor, holdsData } = look;
  const cutoff = look.cutoff.getTime();
  const now = () => look.now().getTime();
  const gone: ExecutionTree[] = [];
  // every page is a full one: a store that lists a folder is asked as seldom as it can be
  const size = Math.min(look.limit, CANDIDATES_PER_READ);
  await connection.serve(() => {
    liftedStaleMarks(connection, now());
  });
  do {
    const after = cursor.position;
    const page = await connection.serve(() =>
      markedPage(connection, { cutoff, now: now() }, after, size),
    );
    const last = page.at(-1);
    cursor.position = last === undefined ? undefined : positionOf(last.row);
    if (last === undefined) return gone;
    const settled = (answers: readonly boolean[]) =>
      connection.serve(() => settledPage(connection, page, { cutoff, answers }));
    // Stryker disable next-line ArrayDeclaration: equivalent — `settledPage` tests `answers[at] !== false`, which is true for `"Stryker was here"` just as for `undefined`
    const answers = await answersOf(page, holdsData, () => settled([]));
    const went = await settled(answers);
    gone.push(...went);
    if (answers.length < page.length) {
      const decided = page[answers.length - 1];
      cursor.position = decided === undefined ? after : positionOf(decided.row);
      return gone;
    }
    // a short page: every candidate was read, the next ask starts over
    if (page.length < size) {
      cursor.position = undefined;
      return gone;
    }
    // a page the stores hold whole: the rows are asked about a page a look, never all of them at every one
    if (went.length === 0) return gone;
  } while (gone.length + size <= look.limit && look.isOver?.() === false);
  return gone;
}
