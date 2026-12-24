// #1465 part 2: the child queue contract — its build cases (the allowlist, the rank, the fail-closed rows, two builds
// racing, a requeue by another build) with every case before them — on the in-memory and the SQLite queue, so the
// mutation shard of the resume reads what the claim's filter must do.
import { childExecutionQueueContract, StoreCapability } from "../../src/testing/contracts/index.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { inMemoryTarget, sqliteTarget } from "../infrastructure/contracts/store-kinds.js";

childExecutionQueueContract({
  ...inMemoryTarget(
    ({ clock, application, database }) =>
      new InMemoryChildExecutionQueueRepository(clock, application, database),
  ),
  name: "the in-memory child queue, build cases",
});

childExecutionQueueContract({
  ...sqliteTarget(
    ({ clock, application, connection }) =>
      new SqliteChildExecutionQueueRepository(connection(), clock, application),
  ),
  name: "the SQLite child queue, build cases",
  // #1555: the file's other connections wake it, so its watch cases run
  capabilities: [StoreCapability.WatchQueued],
});
