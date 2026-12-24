import { erasureFinished } from "./erasure-finished.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { erasedRoot } from "./in-memory-erase-root-queue.js";

/** The rows of trees whose fence is marked erased that their erasure left behind: the sweeps of the two stores erase them. */

const isMarked = (database: InMemoryDatabase, tenantId: string, root: string): boolean =>
  database.treeFences.get(treeKeyOf(tenantId, root))?.erasedAt !== undefined;

/** The queued roots of erased trees erased; how many. */
export function markedRootsErased(database: InMemoryDatabase): number {
  let count = 0;
  for (const [key, row] of [...database.rootQueue]) {
    if (row.erased === true || !isMarked(database, row.tenantId, row.executionId)) continue;
    erasedRoot(database, key, row);
    count += 1;
  }
  erasureFinished(count, "rows", "root_execution_queue");
  return count;
}

/** The streams of erased trees erased, their readers woken; how many. */
export function markedStreamsErased(database: InMemoryDatabase): number {
  let count = 0;
  for (const [key, { key: tree }] of [...database.executionStreams]) {
    if (!isMarked(database, tree.tenantId, tree.rootExecutionId)) continue;
    database.executionStreams.delete(key);
    for (const wake of database.executionStreamWatchers.get(key) ?? []) wake();
    count += 1;
  }
  erasureFinished(count, "streams", "execution_stream_heads");
  return count;
}
