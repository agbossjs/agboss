import type { SqliteConnection } from "./sqlite-connection.js";

/** What ended before a time: a paused or running record has no `ended_at`. */
const DELETE_ENDED = "DELETE FROM execution_history WHERE ended_at IS NOT NULL AND ended_at < ?";

/**
 * Deletes, in one transaction, the rows of `execution_history` that ended before `cutoff`, or before the
 * cutoff of their workflow (`@Workflow({ historyTtl })`, #1318); how many.
 */
export function deleteExpiredRows(
  connection: SqliteConnection,
  cutoff: Date,
  cutoffsByWorkflow: ReadonlyMap<string, Date> = new Map(),
): number {
  const { database } = connection;
  return connection.transaction(() => {
    let removed = Number(database.prepare(DELETE_ENDED).run(cutoff.toISOString()).changes);
    const ofWorkflow = database.prepare(`${DELETE_ENDED} AND workflow = ?`);
    for (const [workflow, own] of cutoffsByWorkflow)
      removed += Number(ofWorkflow.run(own.toISOString(), workflow).changes);
    return removed;
  });
}
