/** #1665: the in-memory experiment store and the root queue run the erasure contract's cases of the sticky pins and the shadows, the rows read from the shared database. */
import { describe, it } from "vitest";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { InMemoryExperimentRepository } from "../../src/infrastructure/in-memory-experiment.repository.js";
import type { ErasureContractTarget } from "../../src/testing/contracts/index.js";
import { erasureExperimentCases } from "../../src/testing/contracts/erasure-experiment-cases.js";

const inMemoryTarget: ErasureContractTarget = {
  name: "in memory",
  world: ({ storeClock, application }) => {
    const database = new InMemoryDatabase();
    return {
      stores: {
        leases: new InMemoryExecutionLeaseRepository(storeClock, application, database),
        rootQueue: new InMemoryRootExecutionQueueRepository(storeClock, application, database),
        experiments: new InMemoryExperimentRepository(database),
      },
      rawRows: () =>
        Promise.resolve(
          [...database.experimentPins.values()].map((pin) => ({
            collection: "agboss_experiment_sticky_pins",
            cells: { ...pin, createdAt: pin.createdAt.toISOString() },
          })),
        ),
    };
  },
};

describe("the experiment store and the queued shadows in an erasure, in memory (#1665)", () => {
  for (const one of erasureExperimentCases(inMemoryTarget)) it(one.name, one.run);
});
