// #1616: the fair claim's contracts — the three strategies, the cap, the excluded tenants, a skipped row that charges no one, the
// tenants' virtual time under an erasure — on the core's in-memory and SQLite queues. They are standalone: `storeConformance`
// and the queues' own contracts do not run them, so a store package that does not claim fairly yet stays green (#1628).
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import {
  childQueueFairnessContract,
  rootQueueFairnessContract,
  StoreCapability,
  tenantQueueStateErasureContract,
} from "../../src/testing/contracts/index.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";
import { storeTargets } from "./contracts/store-kinds.js";

for (const target of storeTargets(
  ({ clock, application, database }) =>
    new InMemoryChildExecutionQueueRepository(clock, application, database),
  ({ clock, application, connection }) =>
    new SqliteChildExecutionQueueRepository(connection(), clock, application),
))
  // the capability is the queue contract's: the target of both may be one
  childQueueFairnessContract({ ...target, capabilities: [StoreCapability.WatchQueued] });

for (const target of storeTargets(
  ({ clock, application, database }) =>
    new InMemoryRootExecutionQueueRepository(clock, application, database),
  ({ clock, application, connection }) =>
    new SqliteRootExecutionQueueRepository(connection(), clock, application),
))
  // the capability is the queue contract's: the target of both may be one
  rootQueueFairnessContract({ ...target, capabilities: [StoreCapability.WatchQueued] });

tenantQueueStateErasureContract(sqliteErasureTarget());
