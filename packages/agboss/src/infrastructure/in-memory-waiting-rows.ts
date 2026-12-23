import { ExecutionRecordStatus } from "./execution-record-status.js";

/** What `markWaitingForChildren` reads and writes of a row of either in-memory queue (#1616). */
interface WaitingRow {
  readonly status: ExecutionRecordStatus;
  readonly isWaiting?: boolean | undefined;
}

/** Marks the claimed (or resumed) row of `key` as waiting for its remote children, or at work again; whether there is one. */
export function isMarkedWaitingIn<T extends WaitingRow>(
  queue: Map<string, T>,
  key: string,
  isWaiting: boolean,
): boolean {
  const row = queue.get(key);
  if (row?.status !== ExecutionRecordStatus.Running && row?.status !== ExecutionRecordStatus.Paused)
    return false;
  queue.set(key, { ...row, isWaiting: isWaiting ? true : undefined });
  return true;
}
