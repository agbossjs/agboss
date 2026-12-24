import { ExecutionRecordStatus } from "./execution-record-status.js";
import type { InMemoryDatabase } from "./in-memory-database.js";

/** What `markWaitingForChildren` reads and writes of a row of either in-memory queue (#1616). */
interface WaitingRow {
  readonly status: ExecutionRecordStatus;
  readonly isWaiting?: boolean | undefined;
  readonly waitingToken?: number | undefined;
}

/** One call: the row of `key`, what its worker says, and under which lease. */
interface WaitingMarkCall {
  readonly key: string;
  readonly isWaiting: boolean;
  readonly leaseToken: number;
}

/**
 * Whether the run has moved on from the lease the call was made under: a later one marked the row or moves the run, or a `true` comes
 * after its own lease was released.
 */
function isLate(
  database: InMemoryDatabase,
  row: WaitingRow,
  { key, isWaiting, leaseToken }: WaitingMarkCall,
): boolean {
  if ((row.waitingToken ?? 0) > leaseToken) return true;
  const stored = database.executionLeases.get(key);
  return (
    stored !== undefined && (stored.lease.token > leaseToken || (isWaiting && stored.released))
  );
}

/** Marks the claimed (or resumed) row as waiting for its remote children, or at work again; whether it did. */
export function isMarkedWaitingIn<T extends WaitingRow>(
  database: InMemoryDatabase,
  queue: Map<string, T>,
  mark: WaitingMarkCall,
): boolean {
  const row = queue.get(mark.key);
  if (row?.status !== ExecutionRecordStatus.Running && row?.status !== ExecutionRecordStatus.Paused)
    return false;
  if (isLate(database, row, mark)) return false;
  queue.set(mark.key, {
    ...row,
    isWaiting: mark.isWaiting ? true : undefined,
    waitingToken: mark.leaseToken,
  });
  return true;
}
