import type { UsageRecord } from "./usage.js";

/** Told of every usage record a model call makes (#1612): the instance's metrics count its tokens and USD. */
let usageListener: ((record: UsageRecord) => void) | undefined;

/** Sets who is told of each usage record made (one listener: the process's metrics reading the current step's instance). */
export function listenToUsage(listener: ((record: UsageRecord) => void) | undefined): void {
  usageListener = listener;
}

/** Tells the listener of `record` and gives it back. */
export function tellUsage(record: UsageRecord): UsageRecord {
  usageListener?.(record);
  return record;
}
