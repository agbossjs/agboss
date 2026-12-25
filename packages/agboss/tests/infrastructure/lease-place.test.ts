/**
 * #1616 M4: whether a durable queue sees the rows of the leases, by the backends the stores declare. When it does not, a claimed row
 * without a lease row counts until it ends: a run that works must never be taken for a dead worker's.
 */
import { describe, expect, it } from "vitest";
import { ClusterFenceRows } from "../../src/infrastructure/cluster-fence-rows.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import { leasesBesideChildren, leasesElsewhere } from "../../src/infrastructure/lease-place.js";
import {
  countsRowsAtWork,
  type QueueClaimFairness,
} from "../../src/infrastructure/tenant-fairness.js";
import { marksWaits } from "../../src/application/queue-fairness.js";
import { QueueFairnessWiring } from "../../src/app/remote/queue-fairness-wiring.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";

/** A store of a class that declares no backend. */
class Undeclared {
  readonly rows = [];
}

/** An object of a store's class, none of its parts made: only the class is read. */
const of = (cls: { readonly prototype: object }): object => Object.create(cls.prototype) as object;

const setOf = (leases: object, root: object, child: object) => ({
  executionLeases: leases as Infrastructure["executionLeases"],
  rootQueue: root as Infrastructure["rootQueue"],
  childQueue: child as Infrastructure["childQueue"],
});
const sqliteRoot = of(SqliteRootExecutionQueueRepository);
const sqliteChild = of(SqliteChildExecutionQueueRepository);
const sqliteLeases = of(SqliteExecutionLeaseRepository);
/** Leases on a cluster, mirrored into the database of `database`. */
const clusterOver = (database: object): object => Object.assign(of(ClusterFenceRows), { database });

describe("#1616 M4: whether the queues see the leases", () => {
  it.each([
    ["the core's SQLite stores", sqliteLeases, sqliteRoot, sqliteChild, false],
    [
      "the in-memory stores",
      of(InMemoryExecutionLeaseRepository),
      of(InMemoryRootExecutionQueueRepository),
      of(InMemoryChildExecutionQueueRepository),
      false,
    ],
    [
      "a cluster's leases, mirrored into the queues' database",
      clusterOver(sqliteLeases),
      sqliteRoot,
      sqliteChild,
      false,
    ],
    [
      "a cluster's leases, mirrored into another database",
      clusterOver(new Undeclared()),
      sqliteRoot,
      sqliteChild,
      true,
    ],
    [
      "leases of another backend",
      of(InMemoryExecutionLeaseRepository),
      sqliteRoot,
      sqliteChild,
      true,
    ],
    [
      "a child queue on another backend",
      sqliteLeases,
      sqliteRoot,
      of(InMemoryChildExecutionQueueRepository),
      true,
    ],
    [
      "a root queue on another backend",
      sqliteLeases,
      of(InMemoryRootExecutionQueueRepository),
      sqliteChild,
      true,
    ],
    ["a queue that declares no backend", sqliteLeases, sqliteRoot, new Undeclared(), true],
    ["stores that declare none at all", new Undeclared(), new Undeclared(), new Undeclared(), true],
  ])("%s", (_name, leases, root, child, isElsewhere) => {
    expect(leasesElsewhere(setOf(leases, root, child))).toBe(isElsewhere);
  });
});

const { Fifo, TenantRoundRobin, TenantWeighted, TenantLeastInFlight } = QueueBalancingStrategy;

describe("#1616: who marks its waits, and what the claims are told of the leases", () => {
  it.each([
    [Fifo, undefined, false],
    [TenantRoundRobin, undefined, false],
    [TenantWeighted, undefined, false],
    [TenantLeastInFlight, undefined, true],
    [Fifo, 1, true],
    [TenantRoundRobin, 2, true],
  ])("%s with a cap of %s: marked %s", (balancing, cap, isMarked) => {
    const settings = {
      balancing,
      ...(cap === undefined ? {} : { maxConcurrentPerTenant: cap }),
    };
    expect(countsRowsAtWork(balancing, cap)).toBe(isMarked);
    expect(marksWaits(settings)).toBe(isMarked);
    expect(new QueueFairnessWiring(settings).isWaitMarked).toBe(isMarked);
  });

  it("the instance's cap is counted in the process: no row is marked for it", () => {
    expect(marksWaits({ balancing: Fifo, maxConcurrentPerTenantOnInstance: 1 })).toBe(false);
  });

  it("a claim says that the leases are elsewhere only when it counts rows by them", () => {
    const told = (
      settings: ConstructorParameters<typeof QueueFairnessWiring>[0],
      isElsewhere: boolean,
    ) => new QueueFairnessWiring(settings, { areLeasesElsewhere: isElsewhere }).claim();
    const capped = { balancing: TenantRoundRobin, maxConcurrentPerTenant: 1 };
    const asked: QueueClaimFairness = { strategy: TenantRoundRobin, maxConcurrentPerTenant: 1 };

    expect(told(capped, true)).toEqual({ ...asked, areLeasesElsewhere: true });
    expect(told(capped, false)).toEqual(asked);
    expect(told({ balancing: TenantRoundRobin }, true)).toEqual({ strategy: TenantRoundRobin });
  });
});

describe("#1897: whether the child queue can check a lease in its own transaction", () => {
  it.each([
    ["the core's SQLite stores", sqliteLeases, sqliteChild, true],
    ["a cluster's leases mirrored into its database", clusterOver(sqliteLeases), sqliteChild, true],
    ["leases of another backend", of(InMemoryExecutionLeaseRepository), sqliteChild, false],
    ["a child queue that declares none", sqliteLeases, new Undeclared(), false],
    ["two stores that declare none", new Undeclared(), new Undeclared(), false],
  ])("%s", (_name, leases, child, isBeside) => {
    // the root queue's place does not matter
    expect(leasesBesideChildren(setOf(leases, new Undeclared(), child))).toBe(isBeside);
  });
});
