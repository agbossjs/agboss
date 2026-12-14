/**
 * #1596: a cluster lease store broken on purpose fails the contracts that read both of its backends.
 *
 * - The erasure contract sweeps a cluster lease store's database rows: one whose erasure never reaches the database's fence
 *   row leaves the steer and the pause reason there, named; one that declares only what its cluster holds is still declared
 *   whole (`databaseDataMap()`), and without it the database's collections are undeclared, named.
 * - The cluster lease contract reads what the cluster was told: a `requestCancel` that pushes the marks even when the
 *   database refused the bound cancel (#1552) fails it, and the core's store passes it.
 */
import { describe, expect, it, vi } from "vitest";
import { VirtualClock } from "../../../src/testing/clock.js";
import { probedBody, type ProbeCheck } from "../../../src/testing/contracts/define.js";
import {
  ClusterExecutionLeaseRepository,
  type ClusterLeaseCoordinator,
} from "../../../src/infrastructure/cluster-lease.js";
import type { DataMap } from "../../../src/infrastructure/data-map.js";
import type { CancelRequestArgs } from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryCluster } from "../../../src/infrastructure/in-memory-cluster-lease.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { StoreClock, StoreTimeSource } from "../../../src/infrastructure/clock.js";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import type { ExecutionIdStore } from "../../../src/infrastructure/execution-id-store.js";
import type { ExecutionTree } from "../../../src/infrastructure/execution-tree.repository.js";
import type { ContractTarget } from "../../../src/testing/contracts/instance-context.js";
import { withTarget } from "../../../src/testing/contracts/instance-context.js";
import { erasureCases } from "../../../src/testing/contracts/erasure-cases.js";
import type { ErasureContractTarget } from "../../../src/testing/contracts/erasure-data.js";
import { dataMapsOf } from "../../../src/testing/contracts/erasure-sweep.js";
import { CLUSTER_BOUND_CANCEL_CASES } from "../../../src/testing/contracts/execution-lease-cluster-cancel.cases.js";
import type { ClusterLeaseSet } from "../../../src/testing/contracts/execution-lease-cluster-data.js";
import {
  ClusterOnlyLeases,
  sqliteClusterErasureTarget,
} from "../../infrastructure/contracts/erasure-world.js";
import { inMemoryTarget } from "../../infrastructure/contracts/store-kinds.js";

/** The failure messages of the erasure cases (no faults) of `target` whose names match `only`. */
const failuresOf = async (target: ErasureContractTarget, only: RegExp): Promise<string> => {
  const cases = erasureCases(target, false).filter(
    (one) => one.knownFailing === undefined && only.test(one.name),
  );
  expect(cases.length, "no case matched").toBeGreaterThan(0);
  const failures: string[] = [];
  for (const one of cases)
    await one.run().catch((error: unknown) => {
      failures.push((error as Error).message);
    });
  return failures.join("\n");
};

/** A cluster lease store whose erasure mark never reaches the database: the fence row keeps its free text. */
class ForgetfulLeases extends ClusterOnlyLeases {
  override markErased(): Promise<boolean> {
    return Promise.resolve(true);
  }
}

/** A cluster lease store that declares what its cluster holds and hides the database's rows it writes. */
class HidingLeases extends ClusterOnlyLeases {
  override databaseDataMap(): DataMap | undefined {
    return undefined;
  }
}

describe("#1596: the erasure contract reads a cluster lease store's database rows", () => {
  it("one whose erasure never reaches the database's fence row: the steer and the pause reason are named in agboss_tree_fences", async () => {
    const target = sqliteClusterErasureTarget(
      (cluster, database) => new ForgetfulLeases(cluster, database),
    );

    const text = await failuresOf(target, /^a tenant's erasure/);

    expect(text).toContain("leases.pendingSteer of t-a/o-1 @ agboss_tree_fences.pending_steer");
    expect(text).toContain(
      "leases.pauseReason of t-a/o-1 @ agboss_tree_fences.external_pause_reason",
    );
  });

  it("one that declares only what its cluster holds is declared whole: no undeclared row, and the plan reaches the database's personal columns", async () => {
    const target = sqliteClusterErasureTarget();

    expect(await failuresOf(target, /^(no undeclared|the plan plants)/)).toBe("");
  });

  it("one that hides the database's data map: the fence rows it wrote are undeclared, named", async () => {
    const target = sqliteClusterErasureTarget(
      (cluster, database) => new HidingLeases(cluster, database),
    );

    const text = await failuresOf(target, /^no undeclared/);

    expect(text).toContain("in the raw rows and in no data map");
    expect(text).toContain("agboss_tree_fences");
  });

  it("the sweep's data maps: a cluster lease store's own, then its database store's; a store that is no cluster store gives its own", async () => {
    const database = new InMemoryExecutionLeaseRepository(
      { now: () => new StoreClock(StoreTimeSource.Test, { now: () => new Date(0) }).now() },
      applicationContextOf({
        name: "sweep-test",
        version: "1.0.0",
        instanceId: "i",
        startedAt: new Date(0),
      }),
      new InMemoryDatabase(),
    );
    const coordinator = new InMemoryCluster(() => new Date(0)).coordinatorOf("i");
    const leases = new ClusterOnlyLeases(coordinator, database);

    expect(dataMapsOf({ leases })).toStrictEqual([
      ClusterOnlyLeases.dataMap,
      InMemoryExecutionLeaseRepository.dataMap,
    ]);
    expect(leases.databaseDataMap()).toBe(InMemoryExecutionLeaseRepository.dataMap);
    expect(dataMapsOf({ leases: database })).toStrictEqual([
      InMemoryExecutionLeaseRepository.dataMap,
    ]);
    expect(
      dataMapsOf({ leases: new HidingLeases(coordinator, database) }).map((map) =>
        Object.keys(map.collections),
      ),
    ).toStrictEqual([["cluster_leases", "cluster_lease_marks"]]);
  });
});

/** A cluster lease store that pushes the tree's marks after every cancel, refused or not (#1552 broken on purpose). */
class LoudCancelLeases extends ClusterExecutionLeaseRepository {
  constructor(
    private readonly coordinator: ClusterLeaseCoordinator,
    private readonly ids: ExecutionIdStore,
  ) {
    super(coordinator, ids);
  }

  override async requestCancel(...args: CancelRequestArgs): Promise<boolean> {
    const isMarked = await this.ids.requestCancel(...args);
    const tree: ExecutionTree = args[0];
    await this.coordinator.publishMarks(tree, await this.ids.markedOf(tree));
    return isMarked;
  }
}

const clusters = new WeakMap<object, InMemoryCluster>();

/** The in-memory pair of each instance over one database and one cluster, its cluster store built by `make`. */
const pairTarget = (
  make: (
    coordinator: ClusterLeaseCoordinator,
    ids: ExecutionIdStore,
  ) => ClusterExecutionLeaseRepository,
): ContractTarget<ClusterLeaseSet> =>
  inMemoryTarget<ClusterLeaseSet>((seam) => {
    const cluster = clusters.get(seam.database) ?? new InMemoryCluster(() => seam.clock.now());
    clusters.set(seam.database, cluster);
    const database = new InMemoryExecutionLeaseRepository(
      seam.storeClock,
      seam.application,
      seam.database,
    );
    return {
      cluster: make(cluster.coordinatorOf(seam.instanceId), database),
      database,
      outage: { cluster: () => undefined, database: () => undefined },
      marksPublishedDuring: async (tree, act) => {
        const before = cluster.pushesOf(tree);
        await act();
        return cluster.pushesOf(tree) - before;
      },
    };
  });

const PUBLISHING = CLUSTER_BOUND_CANCEL_CASES.filter((one) => one.probe !== undefined);

describe("#1596: the cluster lease contract reads what the cluster was told of a refused bound cancel", () => {
  it("a requestCancel that pushes the marks when the database refused the bound cancel fails the case", async () => {
    const target = pairTarget((coordinator, ids) => new LoudCancelLeases(coordinator, ids));
    expect(PUBLISHING).toHaveLength(1);

    for (const one of PUBLISHING)
      await expect(withTarget(target, one.run)()).rejects.toThrow(
        /expected 1 to be \+0|expected 1 to be 0/u,
      );
  });

  it("the core's cluster store passes every bound-cancel case", async () => {
    const target = pairTarget(
      (coordinator, ids) => new ClusterExecutionLeaseRepository(coordinator, ids),
    );

    for (const one of CLUSTER_BOUND_CANCEL_CASES) await withTarget(target, one.run)();
  });
});

describe("#1596: a case that reads a target's test hook", () => {
  const probe: ProbeCheck<{ readonly hook?: true }> = {
    name: "Set.hook",
    isPresent: (set) => set.hook === true,
    without: "what the hook shows",
  };
  const contextOf = () => {
    const skip = vi.fn((note: string) => {
      throw new Error(`skipped: ${note}`);
    });
    return { skip, context: { skip } };
  };
  const instancesOf = (first: { readonly hook?: true }, second: { readonly hook?: true }) => ({
    clock: new VirtualClock(new Date(0)),
    first,
    second,
  });

  it("is skipped with the hook's name and reason when no instance has it, and never runs", async () => {
    const { skip, context } = contextOf();
    const body = vi.fn(() => Promise.resolve());

    await expect(probedBody(probe, body, context)(instancesOf({}, {}))).rejects.toThrow(
      "skipped: the target gives no Set.hook: what the hook shows",
    );
    expect(skip).toHaveBeenCalledOnce();
    expect(body).not.toHaveBeenCalled();
  });

  it("fails when one instance has it and the other does not", async () => {
    const { skip, context } = contextOf();
    const body = vi.fn(() => Promise.resolve());

    await expect(probedBody(probe, body, context)(instancesOf({ hook: true }, {}))).rejects.toThrow(
      "[store-conformance.probe-partial] Set.hook is on one instance's set only",
    );
    await expect(probedBody(probe, body, context)(instancesOf({}, { hook: true }))).rejects.toThrow(
      "probe-partial",
    );
    expect(skip).not.toHaveBeenCalled();
    expect(body).not.toHaveBeenCalled();
  });

  it("runs the case when both instances have it", async () => {
    const { skip, context } = contextOf();
    const body = vi.fn(() => Promise.resolve());
    const instances = instancesOf({ hook: true }, { hook: true });

    await probedBody(probe, body, context)(instances);

    expect(body).toHaveBeenCalledWith(instances);
    expect(skip).not.toHaveBeenCalled();
  });
});
