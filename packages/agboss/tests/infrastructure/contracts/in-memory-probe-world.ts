/** #1689: the core's in-memory stores as one world of the tree data probe contract (no raw rows: the probe reads none). */
import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import { InMemoryCheckpointSaver } from "../../../src/infrastructure/contracts.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/child-execution-queue.repository.js";
import { InMemoryExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import { InMemoryExecutionStreamRepository } from "../../../src/infrastructure/execution-stream.repository.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { InMemoryA2ADirectMessageRepository } from "../../../src/infrastructure/in-memory-a2a-direct-message.repository.js";
import { InMemoryA2ATaskRepository } from "../../../src/infrastructure/in-memory-a2a-task.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryFencedEffectRepository } from "../../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { InMemoryFileRepository } from "../../../src/infrastructure/in-memory-file.repository.js";
import { InMemoryOutboundCallRepository } from "../../../src/infrastructure/in-memory-outbound-call.repository.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import { InMemoryReflectionRollupRepository } from "../../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { InMemoryMeshRequestRepository } from "../../../src/infrastructure/mesh-request.repository.js";
import type { ErasureContractTarget } from "../../../src/testing/contracts/index.js";

/** Every in-memory store of one instance over one database: what an application with no storage gets. */
export const inMemoryProbeTarget = (): ErasureContractTarget => ({
  name: "in-memory",
  world: ({ clock, storeClock, application }) => {
    const database = new InMemoryDatabase();
    const leases = new InMemoryExecutionLeaseRepository(storeClock, application, database);
    return {
      stores: {
        leases,
        records: new InMemoryExecutionRecordRepository(clock, randomIdGenerator, database),
        pausedExecutions: new InMemoryPausedExecutionRepository(database),
        executionTrees: new InMemoryExecutionTreeRepository(database),
        checkpointer: new InMemoryCheckpointSaver(database),
        meshRequests: new InMemoryMeshRequestRepository(database),
        a2aTasks: new InMemoryA2ATaskRepository(database),
        a2aFiles: new InMemoryFileRepository(database),
        a2aDirectMessages: new InMemoryA2ADirectMessageRepository(database),
        executionHistory: new InMemoryExecutionHistoryRepository(database),
        childQueue: new InMemoryChildExecutionQueueRepository(clock, application, database),
        rootQueue: new InMemoryRootExecutionQueueRepository(clock, application, database),
        reflectionRollups: new InMemoryReflectionRollupRepository(database),
        executionStreams: new InMemoryExecutionStreamRepository(database),
        fencedEffects: new InMemoryFencedEffectRepository(storeClock, database, leases),
        outboundCalls: new InMemoryOutboundCallRepository(storeClock, database, leases),
      },
      // the probe contract reads no raw rows
      rawRows: () => Promise.resolve([]),
    };
  },
});
