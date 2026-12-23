// #1616: the child queue's and the root queue's contracts — the fair claim's cases (the three strategies, the cap, the excluded
// tenants, a skipped row that charges no one) with every case beside them — on the in-memory and the SQLite queue, so the
// mutation shard `queue-fairness` reads what the order and the cap of a claim must do.
import {
  childExecutionQueueContract,
  rootExecutionQueueContract,
} from "../../src/testing/contracts/index.js";
import { inMemoryStores, sqliteStores } from "./contracts/core-store-sets.js";

for (const stores of [inMemoryStores(), sqliteStores()]) {
  childExecutionQueueContract(stores.childExecutionQueue);
  rootExecutionQueueContract(stores.rootExecutionQueue);
}
