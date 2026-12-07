import type { DatabaseSync } from "node:sqlite";
import { compactedRecordOf, endedStatuses } from "../execution-history-compaction.js";
import type { ExecutionHistoryRecord } from "../execution-history.repository.js";

/**
 * Compacts, in the caller's transaction, up to `limit` rows (every matching row when `limit` is omitted) of
 * `execution_history` that ended before `cutoff` with no feedback, no anomaly and no earlier compaction (#865),
 * each written back by `write`; how many.
 */
export function compactRows(
  database: DatabaseSync,
  cutoff: Date,
  read: (row: unknown) => ExecutionHistoryRecord,
  write: (record: ExecutionHistoryRecord) => void,
  limit?: number,
): number {
  if (limit !== undefined && limit <= 0) return 0;
  const ended = endedStatuses();
  const bounded = limit === undefined ? "" : " ORDER BY ended_at, tenant_id, execution_id LIMIT ?";
  const args =
    limit === undefined
      ? [cutoff.toISOString(), ...ended]
      : [cutoff.toISOString(), ...ended, Math.trunc(limit)];
  const rows = database
    .prepare(
      `SELECT execution_id, record FROM execution_history WHERE payload_compacted = 0 AND feedback_count = 0 AND anomaly_count = 0 AND ended_at IS NOT NULL AND ended_at < ? AND status IN (${ended.map(() => "?").join(", ")})${bounded}`,
    )
    .all(...args);
  for (const row of rows) write(compactedRecordOf(read(row)));
  return rows.length;
}
