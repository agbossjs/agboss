import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type {
  QueuedRootExecution,
  QueuedRootsOfThread,
} from "../../infrastructure/root-execution-queue.repository.js";

/** A root queued at the suite's start on thread `thread-1`, with `fields` over it (#1614). */
export const queuedRoot = (
  executionId: string,
  fields: Partial<QueuedRootExecution> = {},
): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: "thread-1",
  workflow: "items-workflow",
  start: "items-start",
  status: ExecutionRecordStatus.Queued,
  payload: '{"input":{}}',
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00Z"),
  ...fields,
});

/** The roots `queuedRoot` makes on thread `thread-1`: of its tenant and workflow, of no owner, with `fields` over it (#1609). */
export const rootsOfThread = (fields: Partial<QueuedRootsOfThread> = {}): QueuedRootsOfThread => ({
  tenantId: "default",
  threadId: "thread-1",
  workflow: "items-workflow",
  ownerId: undefined,
  ...fields,
});
