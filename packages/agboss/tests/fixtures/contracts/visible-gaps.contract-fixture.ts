// #799: what a store set does not check is shown, never passed — an explorer turned off, a fencing
// set explored below the floor (or not at all), the contracts it does not claim, an optional method
// its store lacks. tests/testing/contracts/visible-gaps.test.ts reads the cases.
import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import { InMemoryExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import {
  childExecutionQueueContract,
  StoreCapability,
  storeConformance,
} from "../../../src/testing/contracts/index.js";
import { inMemoryStores } from "../../infrastructure/contracts/core-store-sets.js";
import { inMemoryTarget, sharedInMemory } from "../../infrastructure/contracts/store-kinds.js";
import { NotifyingQueueRepository } from "./broken-stores.js";
import { FIXTURE_INTERLEAVINGS } from "./fixture-budget.js";

const { executionLease, executionAuditLog, fencedEffect, outboundCall } = inMemoryStores();
const FENCING = { executionLease, executionAuditLog, fencedEffect, outboundCall };

storeConformance({
  name: "leases alone, explorer off",
  stores: { executionLease },
  without: ["fencedEffect", "outboundCall", "executionAuditLog"],
  interleavings: false,
});
storeConformance({ name: "fencing, explorer off", stores: FENCING, interleavings: false });
storeConformance({
  name: "fencing, below the floor",
  stores: FENCING,
  interleavings: { depth: 3, walks: 5, walkDepth: 8 },
});
storeConformance({
  name: "fencing, at the floor",
  stores: FENCING,
  interleavings: FIXTURE_INTERLEAVINGS,
});
storeConformance({
  name: "a queue without a watch",
  stores: {
    childExecutionQueue: inMemoryTarget(
      ({ clock, application, database }) =>
        new InMemoryChildExecutionQueueRepository(clock, application, database),
    ),
  },
});
// #1614: a set that gives its records and not `executionRecordLease`: the records name their backend all the same
class RecordsWithoutBackend extends InMemoryExecutionRecordRepository {
  static override readonly store = { backend: undefined };
}
const recordsOf = (Records: typeof InMemoryExecutionRecordRepository) =>
  inMemoryTarget((seam) =>
    sharedInMemory(
      seam,
      "records",
      () => new Records(seam.clock, randomIdGenerator, seam.database),
    ),
  );
storeConformance({
  name: "records that name no backend",
  stores: { executionRecord: recordsOf(RecordsWithoutBackend) },
});
storeConformance({
  name: "records that name their backend",
  stores: { executionRecord: recordsOf(InMemoryExecutionRecordRepository) },
});
let built = 0;
storeConformance({
  name: "a queue watched on one instance only",
  stores: {
    childExecutionQueue: {
      ...inMemoryTarget(({ clock, application, database }) => {
        built += 1;
        return built % 2 === 1
          ? new NotifyingQueueRepository(clock, application, database)
          : new InMemoryChildExecutionQueueRepository(clock, application, database);
      }),
      capabilities: [StoreCapability.WatchQueued],
    },
  },
});
// #831: what the store declares decides — a watch it has but does not declare fails, a watch it
// declares but lacks fails, a declared watch it has runs
storeConformance({
  name: "a queue with an undeclared watch",
  stores: {
    childExecutionQueue: inMemoryTarget(
      ({ clock, application, database }) =>
        new NotifyingQueueRepository(clock, application, database),
    ),
  },
});
storeConformance({
  name: "a queue declaring a watch it lacks",
  stores: {
    childExecutionQueue: {
      ...inMemoryTarget(
        ({ clock, application, database }) =>
          new InMemoryChildExecutionQueueRepository(clock, application, database),
      ),
      capabilities: [StoreCapability.WatchQueued],
    },
  },
});
childExecutionQueueContract({
  ...inMemoryTarget(
    ({ clock, application, database }) =>
      new NotifyingQueueRepository(clock, application, database),
  ),
  name: "a queue declaring its watch",
  capabilities: [StoreCapability.WatchQueued],
});
