/**
 * #786 AC3: the leases in a cluster, the records in a database. The database's lease row only mirrors the cluster's, so the
 * demand asks the cluster which leases are live — in one call — and refuses to answer when it cannot: a dead holder's tree
 * read as held would sleep for ever at zero pods.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clusterDemandOf, type DemandStores } from "../../src/application/cluster-demand.js";
import { StoreErrorKind } from "../../src/core/error-families/store-errors.js";
import { ClusterExecutionLeaseRepository } from "../../src/infrastructure/cluster-lease.js";
import type { ClusterLeaseCoordinator } from "../../src/infrastructure/cluster-lease-types.js";
import { InMemoryCluster } from "../../src/infrastructure/in-memory-cluster-lease.js";
import type { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import { instanceContextOf } from "../../src/testing/contracts/instance-context.js";
import { treeOf } from "../../src/testing/contracts/wake-demand-data.js";
import { fullStoresOf, plantTrees } from "../../src/testing/contracts/wake-demand-plant.js";
import { minutes, seconds } from "../../src/units/index.js";
import { sqliteErasureTarget } from "../infrastructure/contracts/erasure-world.js";

const TREES = ["root-1", "root-2", "root-3"].map((id) => treeOf(id, { record: "running" }));

let clock: VirtualClock;
let cluster: InMemoryCluster;
let coordinator: ClusterLeaseCoordinator;
let database: SqliteExecutionLeaseRepository;
let stores: DemandStores;

const over = (leases: ClusterLeaseCoordinator): DemandStores => ({
  ...stores,
  executionLeases: new ClusterExecutionLeaseRepository(leases, database),
});

beforeEach(async () => {
  clock = new VirtualClock(new Date(TEST_START));
  const target = sqliteErasureTarget();
  await target.reset?.();
  const world = await target.world(instanceContextOf(clock, "instance-1"));
  database = world.stores.leases as SqliteExecutionLeaseRepository;
  cluster = new InMemoryCluster(() => clock.now());
  coordinator = cluster.coordinatorOf("instance-1");
  const leases = new ClusterExecutionLeaseRepository(coordinator, database);
  const { leases: executionLeases, ...rest } = fullStoresOf("hybrid", { ...world.stores, leases });
  stores = { ...rest, executionLeases, clock };
  await plantTrees({ ...rest, leases }, TREES, clock);
});

const unleased = async (from: DemandStores = stores): Promise<number> =>
  (await clusterDemandOf(from)).unleasedRunningRoots;

describe("#786 AC3: the wake demand over a cluster's leases", () => {
  it("a lease live in the cluster is not demand; one that ran out there is, though its row in the database never expires", async () => {
    expect(await unleased()).toBe(3);

    await stores.executionLeases.acquire("default", "root-1", seconds(30));
    await stores.executionLeases.acquire("default", "root-2", minutes(5));
    expect(await unleased()).toBe(1);

    await clock.advance(seconds(30));
    expect(await unleased()).toBe(2);
  });

  it("a cluster that lost its memory holds nothing: every running tree is demand", async () => {
    await stores.executionLeases.acquire("default", "root-1", minutes(5));
    cluster.forgetCounters();

    expect(await unleased()).toBe(3);
  });

  it("the cluster is asked once for every tree, and not at all when no lease is its own", async () => {
    const asked = vi.fn(coordinator.filterLiveLeases?.bind(coordinator));
    const watched = over(Object.assign(Object.create(coordinator), { filterLiveLeases: asked }));
    await unleased(watched);
    expect(asked).not.toHaveBeenCalled();

    for (const { id } of TREES) await stores.executionLeases.acquire("default", id, minutes(5));
    expect(await unleased(watched)).toBe(0);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(asked.mock.calls[0]?.[0]).toHaveLength(3);
  });

  it("a cluster that is down rejects the read: its leases are not taken for free, nor for live", async () => {
    await stores.executionLeases.acquire("default", "root-1", minutes(5));
    cluster.isDown = true;

    await expect(clusterDemandOf(stores)).rejects.toThrow();
  });

  it("a coordinator that cannot say is refused by name once a lease is its own, and serves while none is", async () => {
    const without = over(
      new Proxy(coordinator, {
        get: (target, key) => {
          const value: unknown = key === "filterLiveLeases" ? undefined : Reflect.get(target, key);
          return typeof value === "function" ? (value.bind(target) as unknown) : value;
        },
      }),
    );
    expect(await unleased(without)).toBe(3);
    await stores.executionLeases.acquire("default", "root-1", minutes(5));

    await expect(clusterDemandOf(without)).rejects.toMatchObject({
      kind: StoreErrorKind.DeploymentUnsupported,
      message: expect.stringContaining("filterLiveLeases") as string,
    });
  });
});
