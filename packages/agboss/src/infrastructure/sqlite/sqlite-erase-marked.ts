import type { DatabaseSync } from "node:sqlite";
import { erasureFinished } from "../erasure-finished.js";
import { oweRewrite } from "./sqlite-rewrite.js";
import type { ScrubbableStore } from "../execution-erasure.js";
import { tombstoneOf } from "./sqlite-erase-actions.js";
import { TreeRow } from "./sqlite-execution-stream-rows.js";

/**
 * The rows of trees whose fence is marked erased that their erasure left behind (an instance of a release that does not know the
 * table ran it): the sweeps of the two stores erase them, a batch in a transaction, so another process gets the file in between.
 */

/** The rows, or the streams, one transaction erases. */
export const MARKED_BATCH = 200;

/** The queued roots of erased trees not erased yet: those that leave a tombstone, for a business key or a schedule's slot, or the others. */
const rootsOf = (isKept: boolean): string =>
  `SELECT q.rowid FROM root_execution_queue q JOIN agboss_tree_fences f
     ON f.tenant_id = q.tenant_id AND f.root_execution_id = q.execution_id AND f.erased_at IS NOT NULL
   WHERE q.erased = 0 AND (q.idempotency_key_digest IS NOT NULL OR q.schedule_slot_key IS NOT NULL) = ${isKept ? "1" : "0"} LIMIT ?`;

const DELETE_PLAIN = `DELETE FROM root_execution_queue WHERE rowid IN (${rootsOf(false)})`;
const TOMBSTONE_KEYED = `UPDATE root_execution_queue SET ${tombstoneOf("root_execution_queue")}
  WHERE rowid IN (${rootsOf(true)})`;

// CROSS JOIN: from the stored streams to each one's fence by its key, never through the fences: an erased tree's row stays for good
const MARKED_STREAMS = `SELECT h.tenant_id, h.root_execution_id, h.thread_id, h.owner_id
  FROM execution_stream_heads h CROSS JOIN agboss_tree_fences f
    ON f.tenant_id = h.tenant_id AND f.root_execution_id = h.root_execution_id AND f.erased_at IS NOT NULL
  LIMIT ?`;

/** One batch of a sweep on the file's database; how much it erased. */
type Batch = (database: DatabaseSync) => number;

/** What a sweep runs on. It has no connection of its own, so each of its statements is in a group the store serves (#1317). */
export interface MarkedSweep {
  /** Runs one batch in a transaction of its own, served by the connection. */
  readonly step: (batch: Batch) => Promise<number>;
  readonly scrub: ScrubbableStore["scrubStorage"];
}

/** `batch`, which leaves the file owing a rewrite when it erased something. */
const owing =
  (batch: Batch): Batch =>
  (database) => {
    const erased = batch(database);
    if (erased > 0) oweRewrite(database);
    return erased;
  };

/** Runs `batch` until it comes back short; what it erased in all. */
async function drained(step: MarkedSweep["step"], batch: Batch): Promise<number> {
  let count = 0;
  for (;;) {
    const erased = await step(owing(batch));
    count += erased;
    if (erased < MARKED_BATCH) return count;
  }
}

/**
 * What was erased goes from the file's unused space and its write-ahead log too, as after an erasure. Every sweep tries, also one that erased nothing: a reader may have
 * held the log when this process, or one that is gone, erased.
 */
async function finished(
  scrub: MarkedSweep["scrub"],
  count: number,
  of: "rows" | "streams",
  table: string,
): Promise<number> {
  await scrub();
  erasureFinished(count, of, table);
  return count;
}

const changesOf =
  (sql: string): Batch =>
  (database) =>
    Number(database.prepare(sql).run(MARKED_BATCH).changes);

/** The queued roots of erased trees erased: one with a business key is tombstoned, any other deleted; how many. */
export async function markedRootsErased({ step, scrub }: MarkedSweep): Promise<number> {
  const plain = await drained(step, changesOf(DELETE_PLAIN));
  const keyed = await drained(step, changesOf(TOMBSTONE_KEYED));
  return finished(scrub, plain + keyed, "rows", "root_execution_queue");
}

/** The streams of erased trees erased, heads and events; how many streams. */
export async function markedStreamsErased({ step, scrub }: MarkedSweep): Promise<number> {
  const count = await drained(step, (database) => {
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
  return finished(scrub, count, "streams", "execution_stream_heads");
}
