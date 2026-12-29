/** The durable root queue (#1614, ADR-0045): its store contract and its built-in SQLite store. */
export {
  RootExecutionQueueRepository,
  type EnqueueRootOutcome,
  type QueuedOfVariant,
  type QueuedRootExecution,
  type QueuedRootsOfThread,
  type RefusedRoot,
  type RootClaimEligibility,
  type RootClaimEntry,
  type RootExecutionQueueCounts,
  type RunningRootPage,
  type SlotTaken,
} from "../infrastructure/root-execution-queue.repository.js";
/** How a claim of the two durable queues shares what waits between tenants (#1616). */
export type { QueueClaimFairness } from "../infrastructure/tenant-fairness.js";
export { SqliteRootExecutionQueueRepository } from "../infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
