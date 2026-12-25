import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import type { StoreDescriptor } from "../../../src/infrastructure/execution-lease.repository.js";
import { splitQueuesContract } from "../../../src/testing/contracts/split-queues.contract.js";
import { brokenSplitTarget } from "./split-queues-base.js";

/** Broken split queue: falsely declares same backend (`"sqlite"`) as DB stores, bypassing deployment-unsupported guards. */
class SameBackendChildQueue extends InMemoryChildExecutionQueueRepository {
  static override readonly store: StoreDescriptor = { backend: "sqlite" };
}

splitQueuesContract(
  brokenSplitTarget("broken: child queue misdeclares same backend", (stores) => ({
    ...stores,
    childQueue: Object.setPrototypeOf(
      stores.childQueue,
      SameBackendChildQueue.prototype,
    ) as typeof stores.childQueue,
  })),
);
