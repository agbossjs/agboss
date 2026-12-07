import type { ExecutionRecordStatus } from "./execution-record.repository.js";

/** What `ChildExecutionQueueRepository` answers besides the child rows: how a claimed child ended, the queue's depth, an open watch. */

/** How a claimed child ended its pass: finished, paused, or failed with its error. */
export interface ChildExecutionEnd {
  /** `Answered` — it reached a finish; `Paused` — it rests at a pause (#333 PR 4); `Failed`. */
  readonly status:
    ExecutionRecordStatus.Answered | ExecutionRecordStatus.Paused | ExecutionRecordStatus.Failed;
  /** A failed child's error (as `QueuedChildExecution.failure`). */
  readonly failure?: string | undefined;
}

/**
 * What the queue holds now over every tenant and tree (#485): the cluster's queued work, read once
 * per metrics collection (`agboss.cluster.children.*`).
 */
export interface ChildExecutionQueueCounts {
  /** Children `Queued`: waiting for an instance to claim them. */
  readonly queued: number;
  /** Children `Running`: claimed by an instance. */
  readonly running: number;
  /** `queuedAt` of the longest-waiting `Queued` child; `undefined` when none is queued. */
  readonly oldestQueuedAt?: Date | undefined;
}

/** What `watchQueued` opened (#777): closed once, when the instance stops. */
export interface ChildExecutionQueueWatch {
  /** Ends the wake-ups and frees what the watch holds (a connection, a cursor). */
  close(): Promise<void>;
}
