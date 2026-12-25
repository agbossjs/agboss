import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { EndedTree } from "../execution-audit-log.repository.js";
import type { IsSweepOver } from "../expiry.js";
import { ExecutionRecordStatus } from "../execution-record-status.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { PARKED } from "./sqlite-root-queue-reads.js";
import { forgetTreeRefusals } from "./sqlite-wake-refusals.js";
import { markedLeaseEnded } from "./sqlite-erasure-trees.js";

/**
 * The lease row of a tree that ended (#1661, SQLite): its lease released (`released` 1, or 2 closed as expired) longer ago
 * than the cutoff and its root's record ended (or gone with its run's `runTtl`), the tree neither erased nor held. A retired
 * lease (3) stays: it is what a stale holder of finished work meets.
 *
 * A lease's key is an EXECUTION id, not always a root's: a child that runs on another instance has a lease of its own, and
 * releases it un-retired when it pauses. So the key is resolved to its root through `execution_ids`, and "ended", "held" and
 * "erased" are that root's, in the look and again in the removal. A key its tenant never claimed resolves to no tree: nothing
 * can say its tree ended, and nothing else would refuse a restart of its tokens, so its row stays (one small row is the price).
 *
 * The execution ids stay for good (an id is never handed out again). The fence row (`agboss_tree_fences`: the owner and thread
 * keys, the erasure mark) stays here and is stamped with when the lease ended (`lease_ended_at`): it is what an erasure by
 * owner or thread finds the tree's data by, so only the GC of fence rows (`sqlite-fence-gc.ts`, #1689) removes it, once no store
 * holds data it locates.
 */

/** A page of candidates: read in one group, decided by `isEnded` (which awaits), removed in another. */
const CANDIDATES_PER_READ = 100;

/** The most candidates one ask decides: of trees kept for good, a look reads this many and the next goes on behind them. */
const CANDIDATES_PER_ASK = 1000;

const Candidate = z.object({
  tenant_id: z.string(),
  execution_id: z.string(),
  root_execution_id: z.string(),
  expires_at: z.number(),
});

interface Position {
  readonly expiresAt: number;
  readonly tenantId: string;
  readonly executionId: string;
}

/** A lease that may go: its key (`lease`, the execution that held it) and the tree that execution belongs to (`tree`). */
interface EndedLease {
  readonly lease: ExecutionTree;
  readonly tree: ExecutionTree;
  readonly position: Position;
}

/** The leases (`l`; the column `root_execution_id` is the key: any execution's id) with the claim (`i`) that names their root. */
const LEASES_OF_TREES = `execution_leases l JOIN execution_ids i
  ON i.execution_id = l.root_execution_id AND i.tenant_id = l.tenant_id`;

/** What a tree's rows must still be, read again where they are removed: nothing moved them since the look. */
const ENDED_AND_PLAIN = `l.released IN (1, 2) AND l.expires_at < ?
  AND NOT EXISTS (SELECT 1 FROM agboss_tree_fences f WHERE f.tenant_id = i.tenant_id
    AND f.root_execution_id = i.root_execution_id AND (f.erased_at IS NOT NULL OR f.hold_reason IS NOT NULL))`;

function candidatesOf(
  connection: SqliteConnection,
  cutoff: number,
  after: Position | undefined,
): readonly EndedLease[] {
  const cursor =
    after === undefined
      ? { sql: "", args: [] }
      : {
          sql: "AND (l.expires_at, l.tenant_id, l.root_execution_id) > (?, ?, ?)",
          args: [after.expiresAt, after.tenantId, after.executionId],
        };
  return connection.database
    .prepare(
      `SELECT l.tenant_id, l.root_execution_id AS execution_id, i.root_execution_id, l.expires_at FROM ${LEASES_OF_TREES}
       WHERE ${ENDED_AND_PLAIN} ${cursor.sql}
       ORDER BY l.expires_at, l.tenant_id, l.root_execution_id LIMIT ?`,
    )
    .all(cutoff, ...cursor.args, CANDIDATES_PER_READ)
    .map((found) => {
      const row = Candidate.parse(found);
      const { tenant_id: tenantId, execution_id: executionId, expires_at: expiresAt } = row;
      return {
        lease: { tenantId, rootExecutionId: executionId },
        tree: { tenantId, rootExecutionId: row.root_execution_id },
        position: { expiresAt, tenantId, executionId },
      };
    });
}

/** Whether a worker may still take the tree's root: its queue row waits, is parked (#1890) or runs. A save may land after `isEnded` was asked. */
const isQueued = (database: DatabaseSync, tree: ExecutionTree): boolean =>
  database
    .prepare(
      `SELECT 1 AS found FROM root_execution_queue WHERE tenant_id = ? AND execution_id = ? AND (status IN (?, ?) OR (${PARKED}))`,
    )
    .get(
      ...[tree.tenantId, tree.rootExecutionId],
      ...[ExecutionRecordStatus.Queued, ExecutionRecordStatus.Running],
    ) !== undefined;

/** One lease row removed in one transaction, only while it and its root are still what the look found; whether it was. */
function removed(
  connection: SqliteConnection,
  { lease, tree }: { readonly lease: ExecutionTree; readonly tree: ExecutionTree },
  cutoff: number,
): boolean {
  return connection.transaction(() => {
    const { database } = connection;
    const still = database
      .prepare(
        `SELECT 1 FROM ${LEASES_OF_TREES} WHERE l.tenant_id = ? AND l.root_execution_id = ? AND ${ENDED_AND_PLAIN}`,
      )
      .get(lease.tenantId, lease.rootExecutionId, cutoff);
    if (still === undefined || isQueued(database, tree)) return false;
    // #1689 review: the last token is kept first, so the key is never taken again — else the lease row stays
    if (!markedLeaseEnded(database, lease)) return false;
    // #1689: the fence row learns when its root's lease ended — what the GC of fence rows counts its horizon from (a
    // child's key matches no fence row: the tree has one, its root's)
    database
      .prepare(
        `UPDATE agboss_tree_fences SET lease_ended_at = (SELECT l.expires_at FROM execution_leases l
           WHERE l.tenant_id = agboss_tree_fences.tenant_id AND l.root_execution_id = agboss_tree_fences.root_execution_id)
         WHERE tenant_id = ? AND root_execution_id = ?`,
      )
      .run(lease.tenantId, lease.rootExecutionId);
    database
      .prepare("DELETE FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?")
      .run(lease.tenantId, lease.rootExecutionId);
    forgetTreeRefusals(database, tree);
    return true;
  });
}

/** Where the last look of a store stopped: the next goes on from there, so trees the look kept never starve the ones behind them. */
export interface EndedTreeCursor {
  position?: Position | undefined;
}

/**
 * The leases this look removed (by their key: a root's or a child's execution id), at most `limit`. The walk ends early once
 * `isOver`, or after `CANDIDATES_PER_ASK` of them (#1689 review): a tree that is kept for good stays a candidate, so without
 * a bound a look reads all of them. At least one candidate is decided per look, and the next goes on after the last one.
 */
export async function deleteEndedTrees(
  connection: SqliteConnection,
  look: {
    readonly cutoff: Date;
    readonly limit: number;
    readonly isEnded: EndedTree;
    readonly isOver?: IsSweepOver | undefined;
    readonly cursor: EndedTreeCursor;
  },
): Promise<readonly ExecutionTree[]> {
  const cutoff = look.cutoff.getTime();
  const gone: ExecutionTree[] = [];
  let after = look.cursor.position;
  let decided = 0;
  const isOver = (): boolean =>
    decided >= CANDIDATES_PER_ASK || (decided > 0 && look.isOver?.() === true);
  while (gone.length < look.limit) {
    const from = after;
    const page = await connection.serve(() => candidatesOf(connection, cutoff, from));
    for (const { lease, tree, position } of page) {
      if (isOver()) return gone;
      decided += 1;
      // the next look goes on after the last candidate this one decided, never past one it did not reach
      after = position;
      look.cursor.position = after;
      const isGone =
        (await look.isEnded(tree)) &&
        (await connection.serve(() => removed(connection, { lease, tree }, cutoff)));
      if (isGone) gone.push(lease);
      if (gone.length >= look.limit) return gone;
    }
    // a short page: every candidate was read, the next look starts over
    if (page.length < CANDIDATES_PER_READ) {
      look.cursor.position = undefined;
      return gone;
    }
  }
  return gone;
}
