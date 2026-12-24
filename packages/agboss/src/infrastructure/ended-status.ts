import { ExecutionRecordStatus } from "./execution-record-status.js";

const ENDED: readonly string[] = [
  ExecutionRecordStatus.Answered,
  ExecutionRecordStatus.Failed,
  ExecutionRecordStatus.Guarded,
  ExecutionRecordStatus.Stopped,
  ExecutionRecordStatus.Cancelled,
];

/** Whether a root's record says that its tree is over: no pass moves it again. A paused root is not. */
export const isEndedStatus = (status: string): boolean => ENDED.includes(status);
