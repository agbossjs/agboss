// #1616: the fair claim's contracts — the three strategies, the cap, the excluded tenants, a skipped row that charges no one, the
// tenants' virtual time under an erasure — on the core's in-memory and SQLite queues. They are standalone: `storeConformance`
// and the queues' own contracts do not run them, so a store package that does not claim fairly yet stays green (#1628).
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import type { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import {
  childQueueFairnessContract,
  rootQueueFairnessContract,
  StoreCapability,
  tenantCapContract,
  tenantQueueStateErasureContract,
  type ErasureContractTarget,
  type TenantCapStores,
} from "../../src/testing/contracts/index.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";
import { storeTargets } from "./contracts/store-kinds.js";

for (const target of storeTargets<ChildExecutionQueueRepository>(
  ({ clock, application, database }) =>
    new InMemoryChildExecutionQueueRepository(clock, application, database),
  ({ clock, application, connection }) =>
    new SqliteChildExecutionQueueRepository(connection(), clock, application),
))
  // the capability is the queue contract's: the target of both may be one
  childQueueFairnessContract({ ...target, capabilities: [StoreCapability.WatchQueued] });

for (const target of storeTargets<RootExecutionQueueRepository>(
  ({ storeClock, application, database }) =>
    new InMemoryRootExecutionQueueRepository(storeClock, application, database),
  ({ storeClock, application, connection }) =>
    new SqliteRootExecutionQueueRepository(connection(), storeClock, application),
))
  // the capability is the queue contract's: the target of both may be one
  rootQueueFairnessContract({ ...target, capabilities: [StoreCapability.WatchQueued] });

for (const target of storeTargets<TenantCapStores>(
  ({ clock, storeClock, application, database }) => ({
    rootQueue: new InMemoryRootExecutionQueueRepository(storeClock, application, database),
    childQueue: new InMemoryChildExecutionQueueRepository(clock, application, database),
    leases: new InMemoryExecutionLeaseRepository(storeClock, application, database),
  }),
  ({ clock, storeClock, application, connection }) => ({
    rootQueue: new SqliteRootExecutionQueueRepository(connection(), storeClock, application),
    childQueue: new SqliteChildExecutionQueueRepository(connection(), clock, application),
    leases: new SqliteExecutionLeaseRepository(connection(), storeClock, application),
  }),
))
  tenantCapContract(target);

tenantQueueStateErasureContract(sqliteErasureTarget());

/** SQLite's stores without the root queue: a set of coordination stores may have the child queue alone. */
const childOnlyTarget = (): ErasureContractTarget => {
  const target = sqliteErasureTarget();
  return {
    ...target,
    name: "SQLite, the child queue alone",
    world: async (...given) => {
      const world = await target.world(...given);
      const { rootQueue: _left, ...stores } = world.stores;
      return { ...world, stores };
    },
  };
};

tenantQueueStateErasureContract(childOnlyTarget());
