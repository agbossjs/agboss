import type { DatabaseSync } from "node:sqlite";
import { erasureFinished } from "../erasure-finished.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { tombstoneOf } from "./sqlite-erase-by-map.js";
import { TreeRow } from "./sqlite-execution-stream-rows.js";
import { scrubbingOn } from "./sqlite-scrub.js";

/**
 * The rows of trees whose fence is marked erased that their erasure left behind (an instance of a release that does not know the
 * table ran it): the sweeps of the two stores erase them, a batch in a transaction, so another process gets the file in between.
 */

/** The rows, or the streams, one transaction erases. */
export const MARKED_BATCH = 200;

/** The queued roots of erased trees not erased yet, with a business key or without one. */
const rootsOf = (key: "IS NULL" | "IS NOT NULL"): string =>
  `SELECT q.rowid FROM root_execution_queue q JOIN agboss_tree_fences f
     ON f.tenant_id = q.tenant_id AND f.root_execution_id = q.execution_id AND f.erased_at IS NOT NULL
   WHERE q.erased = 0 AND q.idempotency_key_digest ${key} LIMIT ?`;

const DELETE_PLAIN = `DELETE FROM root_execution_queue WHERE rowid IN (${rootsOf("IS NULL")})`;
const TOMBSTONE_KEYED = `UPDATE root_execution_queue SET ${tombstoneOf("root_execution_queue")}
  WHERE rowid IN (${rootsOf("IS NOT NULL")})`;

// CROSS JOIN: from the stored streams to each one's fence by its key, never through the fences, which no sweep removes
const MARKED_STREAMS = `SELECT h.tenant_id, h.root_execution_id, h.thread_id, h.owner_id
  FROM execution_stream_heads h CROSS JOIN agboss_tree_fences f
    ON f.tenant_id = h.tenant_id AND f.root_execution_id = h.root_execution_id AND f.erased_at IS NOT NULL
  LIMIT ?`;

/** Runs `batch` in a transaction of its own until it comes back short; what it erased in all. */
async function drained(
  connection: SqliteConnection,
  batch: (database: DatabaseSync) => number,
): Promise<number> {
  let count = 0;
  for (;;) {
    const erased = await connection.serve(() =>
      connection.transaction(() => batch(connection.database)),
    );
    count += erased;
    if (erased < MARKED_BATCH) return count;
  }
}

/** The connections whose last scrub met a reader: what was erased is still in the write-ahead log. */
const unclean = new WeakSet<SqliteConnection>();

/** What was erased goes from the write-ahead log too, as after an erasure; a log that a reader held is scrubbed again by the next sweep. */
async function finished(
  connection: SqliteConnection,
  count: number,
  of: "rows" | "streams",
  table: string,
): Promise<number> {
  if (count > 0 || unclean.has(connection)) {
    const { isClean } = await scrubbingOn(() => connection)();
    if (isClean) unclean.delete(connection);
    else unclean.add(connection);
  }
  erasureFinished(count, of, table);
  return count;
}

const changesOf = (sql: string) => (database: DatabaseSync) =>
  Number(database.prepare(sql).run(MARKED_BATCH).changes);

/** The queued roots of erased trees erased: one with a business key is tombstoned, any other deleted; how many. */
export async function markedRootsErased(connection: SqliteConnection): Promise<number> {
  const plain = await drained(connection, changesOf(DELETE_PLAIN));
  const keyed = await drained(connection, changesOf(TOMBSTONE_KEYED));
  return finished(connection, plain + keyed, "rows", "root_execution_queue");
}

/** The streams of erased trees erased, heads and events; how many streams. */
export async function markedStreamsErased(connection: SqliteConnection): Promise<number> {
  const count = await drained(connection, (database) => {
    const trees = database
      .prepare(MARKED_STREAMS)
      .all(MARKED_BATCH)
      .map((row) => TreeRow.parse(row));
    for (const table of ["execution_stream_events", "execution_stream_heads"]) {
      const removal = database.prepare(
        `DELETE FROM ${table} WHERE tenant_id = ? AND root_execution_id = ?`,
      );
      for (const tree of trees) removal.run(tree.tenant_id, tree.root_execution_id);
    }
    return trees.length;
  });
  return finished(connection, count, "streams", "execution_stream_heads");
}
