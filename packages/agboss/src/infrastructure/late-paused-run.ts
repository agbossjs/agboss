import { ExecutionRecordStatus } from "./execution-record-status.js";

/** A root's record as the save of a paused run reads it. */
interface RunRecord {
  readonly status: string;
  readonly place: number;
}

/** The statuses of a root that is not over. */
export const NOT_ENDED: readonly string[] = [
  ExecutionRecordStatus.Queued,
  ExecutionRecordStatus.Running,
  ExecutionRecordStatus.Paused,
];

/**
 * Whether a paused run comes late (#1889): its own tree is over, or the thread keeps the run of a record appended after its
 * own that is not over. The SQLite store asks the same in one statement (`sqlite/sqlite-paused-run-rows.ts`).
 */
export const isLatePausedRun = (own: RunRecord, kept: RunRecord | undefined): boolean =>
  !NOT_ENDED.includes(own.status) ||
  (kept !== undefined && NOT_ENDED.includes(kept.status) && kept.place > own.place);
