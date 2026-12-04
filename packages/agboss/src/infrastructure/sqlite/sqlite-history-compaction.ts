import type { DatabaseSync } from "node:sqlite";
import { compactedRecordOf, endedStatuses } from "../execution-history-compaction.js";
import type { ExecutionHistoryRecord } from "../execution-history.repository.js";

/**
 * Compacts, in the caller's transaction, every row of `execution_history` that ended before `cutoff` with no feedback, no
 * anomaly and no earlier compaction (#865), each written back by `write`; how many.
 */
export function compactRows(
  database: DatabaseSync,
  cutoff: Date,
  read: (row: unknown) => ExecutionHistoryRecord,
  write: (record: ExecutionHistoryRecord) => void,
): number {
  const ended = endedStatuses();
  const rows = database
    .prepare(
      `SELECT execution_id, record FROM execution_history WHERE payload_compacted = 0 AND feedback_count = 0 AND anomaly_count = 0 AND ended_at IS NOT NULL AND ended_at < ? AND status IN (${ended.map(() => "?").join(", ")})`,
    )
    .all(cutoff.toISOString(), ...ended);
  for (const row of rows) write(compactedRecordOf(read(row)));
  return rows.length;
}
