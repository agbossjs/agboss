// #1616: the fair claim's contracts — the three strategies, the cap, the excluded tenants, a skipped row that charges no one, the
// tenants' virtual time under an erasure — on the core's in-memory and SQLite queues. They are standalone: `storeConformance`
// and the queues' own contracts do not run them, so a store package that does not claim fairly yet stays green (#1628).
import { describe, expect, it } from "vitest";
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

describe("SQLite root row mapping", () => {
  it("maps is_waiting = 1 to isWaiting: true and 0/null to undefined", async () => {
    const { rootOf } = await import("../../src/infrastructure/sqlite/sqlite-root-queue-rows.js");
    const base = {
      tenant_id: "t-1",
      execution_id: "e-1",
      thread_id: "th-1",
      owner_id: null,
      workflow: "wf",
      start_name: "start",
      status: "running",
      payload: "{}",
      tenant_weight: 1,
      queued_at: 1000,
      instance_id: "i-1",
      claimed_at: 2000,
      ended_at: null,
      build_id: null,
      snapshot_hash: null,
      build_sequence: null,
      idempotency_key_digest: null,
      fingerprint: null,
      idempotency_expires_at: null,
      schedule_slot_key: null,
      target_build_id: null,
      target_profile: null,
      experiment_id: null,
      variant_id: null,
      is_shadow_dry_run: null,
      source_execution_id: null,
      erased: 0,
      payload_codec: null,
      is_waiting: 1,
      waiting_token: 3,
      fair_charge: null,
    };

    expect(rootOf(base).isWaiting).toBe(true);
    expect(rootOf({ ...base, is_waiting: 0 }).isWaiting).toBeUndefined();
    expect(rootOf({ ...base, is_waiting: null }).isWaiting).toBeUndefined();
  });
});
