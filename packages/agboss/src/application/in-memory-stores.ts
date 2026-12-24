import type { Class } from "../components/injection.js";
import { InMemoryChildExecutionQueueRepository } from "../infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryCheckpointSaver } from "../infrastructure/contracts.js";
import { InMemoryCostLedgerRepository } from "../infrastructure/cost-ledger.repository.js";
import { InMemoryExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import { InMemoryExecutionLeaseRepository } from "../infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../infrastructure/execution-record.repository.js";
import { InMemoryExecutionStreamRepository } from "../infrastructure/execution-stream.repository.js";
import { InMemoryPausedExecutionRepository } from "../infrastructure/in-memory-paused-execution.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../infrastructure/in-memory-root-execution-queue.repository.js";
import { MemorySaver } from "../langchain-adapter/checkpoints.js";

/**
 * The built-in in-memory classes the assembly warnings ask about (and LangGraph's `MemorySaver` listed as it is): lost on
 * restart, not shared by instances. A project's own subclass is its own choice and is not flagged.
 */
export const IN_MEMORY_STORES: readonly Class[] = [
  InMemoryCostLedgerRepository,
  InMemoryPausedExecutionRepository,
  InMemoryCheckpointSaver,
  MemorySaver,
  InMemoryExecutionHistoryRepository,
  InMemoryChildExecutionQueueRepository,
  InMemoryRootExecutionQueueRepository,
  InMemoryExecutionStreamRepository,
  InMemoryExecutionRecordRepository,
  InMemoryExecutionLeaseRepository,
];
