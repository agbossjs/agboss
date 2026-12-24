import { ExecutionRecordStatus } from "./execution-record-status.js";
import type { InMemoryDatabase } from "./in-memory-database.js";

/** The statuses of a queue row that a build may still have to claim: it waits, or its claimer may die and put it back. */
const UNENDED: readonly ExecutionRecordStatus[] = [
  ExecutionRecordStatus.Queued,
  ExecutionRecordStatus.Running,
];

/** The snapshots the unended rows of the in-memory queues name: the sweep keeps them. */
export const queuedSnapshotsIn = (database: InMemoryDatabase): readonly string[] =>
  [...database.rootQueue.values(), ...database.childQueue.values()].flatMap((row) =>
    UNENDED.includes(row.status) ? (row.snapshotHash ?? []) : [],
  );
