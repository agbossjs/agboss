import { ExecutionRecordStatus } from "./execution-record-status.js";

/** A `written` record is a past turn that was never run: nothing of it can still move, and taken for live it would keep its thread for ever. */
const ENDED: readonly string[] = [
  ExecutionRecordStatus.Answered,
  ExecutionRecordStatus.Failed,
  ExecutionRecordStatus.Guarded,
  ExecutionRecordStatus.Stopped,
  ExecutionRecordStatus.Cancelled,
  ExecutionRecordStatus.Written,
];

/** Whether a root's record says that its tree is over: no pass moves it again. A paused root is not. */
export const isEndedStatus = (status: string): boolean => ENDED.includes(status);
