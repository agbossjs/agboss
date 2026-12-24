import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { WakeDemandContractTarget } from "../../../src/testing/contracts/wake-demand-data.js";
import { storeClockOf } from "../../helpers/store-clock.js";

/** The in-memory defaults over one `InMemoryDatabase`, as an application composes them (#786). */
export const inMemoryWakeTarget = (): WakeDemandContractTarget => ({
  name: "in memory",
  world: ({ clock, storeClock, application }) => {
    const database = new InMemoryDatabase();
    return {
      stores: {
        leases: new InMemoryExecutionLeaseRepository(storeClock, application, database),
        records: new InMemoryExecutionRecordRepository(clock, randomIdGenerator, database),
        pausedExecutions: new InMemoryPausedExecutionRepository(database),
        childQueue: new InMemoryChildExecutionQueueRepository(clock, application, database),
        rootQueue: new InMemoryRootExecutionQueueRepository(
          storeClockOf(clock),
          application,
          database,
        ),
      },
    };
  },
});
