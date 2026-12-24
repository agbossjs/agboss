/** The durable root queue (#1614, ADR-0045): its store contract and its built-in SQLite store. */
export {
  RootExecutionQueueRepository,
  type EnqueueRootOutcome,
  type QueuedRootExecution,
  type QueuedRootsOfThread,
  type RootClaimEligibility,
  type RootClaimEntry,
  type RootExecutionQueueCounts,
  type RunningRootPage,
  type SlotTaken,
} from "../infrastructure/root-execution-queue.repository.js";
export { SqliteRootExecutionQueueRepository } from "../infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
