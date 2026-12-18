import { z } from "zod";
import type { EndedTree } from "../execution-audit-log.repository.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type { SqliteConnection } from "./sqlite-connection.js";

/**
 * The metadata of trees that ended (#1661, SQLite): the lease row, the fence row and the execution ids of a tree
 * nobody can move any more — its lease released (`released` 1, or 2 closed as expired) longer ago than the cutoff, its
 * root's record ended (or gone with its run's `runTtl`), the tree neither erased (`erased_at`: a GDPR tombstone, never
 * removed) nor held. A retired lease (3) stays: it is what a stale holder of finished work meets.
 */

/** A page of candidates: read in one group, decided by `isEnded` (which awaits), removed in another. */
const CANDIDATES_PER_READ = 100;

const Candidate = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  expires_at: z.number(),
});

interface Position {
  readonly expiresAt: number;
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/** What a tree's rows must still be, read again where they are removed: nothing moved them since the look. */
const ENDED_AND_PLAIN = `l.released IN (1, 2) AND l.expires_at < ?
  AND NOT EXISTS (SELECT 1 FROM agboss_tree_fences f WHERE f.tenant_id = l.tenant_id
    AND f.root_execution_id = l.root_execution_id AND (f.erased_at IS NOT NULL OR f.hold_reason IS NOT NULL))`;

function candidatesOf(
  connection: SqliteConnection,
  cutoff: number,
  after: Position | undefined,
): { readonly trees: readonly ExecutionTree[]; readonly last: Position | undefined } {
  const cursor =
    after === undefined
      ? { sql: "", args: [] }
      : {
          sql: "AND (l.expires_at, l.tenant_id, l.root_execution_id) > (?, ?, ?)",
          args: [after.expiresAt, after.tenantId, after.rootExecutionId],
        };
  const rows = connection.database
    .prepare(
      `SELECT l.tenant_id, l.root_execution_id, l.expires_at FROM execution_leases l
       WHERE ${ENDED_AND_PLAIN} ${cursor.sql}
       ORDER BY l.expires_at, l.tenant_id, l.root_execution_id LIMIT ?`,
    )
    .all(cutoff, ...cursor.args, CANDIDATES_PER_READ)
    .map((row) => Candidate.parse(row));
  const tail = rows.at(-1);
  return {
    trees: rows.map((row) => ({
      tenantId: row.tenant_id,
      rootExecutionId: row.root_execution_id,
    })),
    last:
      tail === undefined
        ? undefined
        : {
            expiresAt: tail.expires_at,
            tenantId: tail.tenant_id,
            rootExecutionId: tail.root_execution_id,
          },
  };
}

/** One tree's rows removed in one transaction, only while they are still what the look found; whether they were. */
function removed(connection: SqliteConnection, tree: ExecutionTree, cutoff: number): boolean {
  return connection.transaction(() => {
    const { database } = connection;
    const still = database
      .prepare(
        `SELECT 1 FROM execution_leases l WHERE l.tenant_id = ? AND l.root_execution_id = ? AND ${ENDED_AND_PLAIN}`,
      )
      .get(tree.tenantId, tree.rootExecutionId, cutoff);
    if (still === undefined) return false;
    database
      .prepare("DELETE FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?")
      .run(tree.tenantId, tree.rootExecutionId);
    database
      .prepare(
        "DELETE FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ? AND erased_at IS NULL AND hold_reason IS NULL",
      )
      .run(tree.tenantId, tree.rootExecutionId);
    database
      .prepare("DELETE FROM execution_ids WHERE tenant_id = ? AND root_execution_id = ?")
      .run(tree.tenantId, tree.rootExecutionId);
    return true;
  });
}

/** Where the last look of a store stopped: the next goes on from there, so trees the look kept never starve the ones behind them. */
export interface EndedTreeCursor {
  position: Position | undefined;
}

/** The trees whose metadata this look removed, at most `limit`. */
export async function deleteEndedTrees(
  connection: SqliteConnection,
  look: {
    readonly cutoff: Date;
    readonly limit: number;
    readonly isEnded: EndedTree;
    readonly cursor: EndedTreeCursor;
  },
): Promise<readonly ExecutionTree[]> {
  const cutoff = look.cutoff.getTime();
  const gone: ExecutionTree[] = [];
  let after = look.cursor.position;
  while (gone.length < look.limit) {
    const from = after;
    const page = await connection.serve(() => candidatesOf(connection, cutoff, from));
    for (const tree of page.trees) {
      if (gone.length >= look.limit) break;
      if (!(await look.isEnded(tree))) continue;
      if (await connection.serve(() => removed(connection, tree, cutoff))) gone.push(tree);
    }
    after = page.last;
    // a short page: every candidate was read, the next look starts over
    if (page.trees.length < CANDIDATES_PER_READ) {
      look.cursor.position = undefined;
      return gone;
    }
    look.cursor.position = after;
  }
  return gone;
}
