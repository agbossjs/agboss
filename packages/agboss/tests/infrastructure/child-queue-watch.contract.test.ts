// #777: a queue with a watch passes the child execution queue contract, its watch cases included
// (the in-memory queue has none: those cases check that it declares none; SQLite's is #1555's poll of the file).
import { childExecutionQueueContract, StoreCapability } from "../../src/testing/contracts/index.js";
import { NotifyingQueueRepository } from "../fixtures/contracts/broken-stores.js";
import { inMemoryTarget } from "./contracts/store-kinds.js";

childExecutionQueueContract({
  ...inMemoryTarget(
    ({ clock, application, database }) =>
      new NotifyingQueueRepository(clock, application, database),
  ),
  name: "a queue with a watch",
  capabilities: [StoreCapability.WatchQueued],
});
