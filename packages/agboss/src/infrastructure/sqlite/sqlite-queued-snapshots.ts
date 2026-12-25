import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { PARKED } from "./sqlite-root-queue-reads.js";

const HashRow = z.object({ snapshot_hash: z.string() });

/** The rows a build may still have to claim: they wait, or their claimer may die and a sweep puts them back. */
const NAMED = `SELECT snapshot_hash FROM root_execution_queue
  WHERE snapshot_hash IS NOT NULL AND erased = 0 AND (status IN ('queued', 'running') OR (${PARKED}))
  UNION SELECT snapshot_hash FROM child_execution_queue
  WHERE snapshot_hash IS NOT NULL AND status IN ('queued', 'running')`;

/** The snapshots the unended rows of the file's queues name: the sweep keeps them. */
export const queuedSnapshotsOn = (database: DatabaseSync): readonly string[] =>
  database
    .prepare(NAMED)
    .all()
    .map((row) => HashRow.parse(row).snapshot_hash);
