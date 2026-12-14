/**
 * #1601: an erased tree leaves no free text in the cluster. `ClusterExecutionLeaseRepository.markErased` commits the
 * database's `erased_at` first, then erases the cluster (`ClusterLeaseCoordinator.markErased`) whatever the database
 * answered; a cluster that fails rejects the call, and a retry erases it. The in-memory double drops the cached pause
 * reason and keeps it out for good, so a push read before the erasure and landing after it carries no reason.
 */
import { describe, expect, it, vi } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import {
  ClusterExecutionLeaseRepository,
  type ClusterLeaseCoordinator,
} from "../../src/infrastructure/cluster-lease.js";
import type { TreeMarks } from "../../src/infrastructure/execution-lease-contract.js";
import type { ExecutionTree } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryCluster } from "../../src/infrastructure/in-memory-cluster-lease.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";

const TREE = { tenantId: "t-a", rootExecutionId: "root-1" } as const;
const OTHER = { tenantId: "t-a", rootExecutionId: "root-2" } as const;
const KEYS = { ...TREE, ownerId: "o-1", threadId: "th-1" } as const;
const REASON = "Alice asked to pause: call her on +1 555 0100";

const databaseOf = (): InMemoryExecutionLeaseRepository =>
  new InMemoryExecutionLeaseRepository(
    { now: () => new Date(0) } as never,
    applicationContextOf({
      name: "cluster-erasure-test",
      version: "1.0.0",
      instanceId: "i-1",
      startedAt: new Date(0),
    }),
    new InMemoryDatabase(),
  );

const pausedTo = (reason: string): TreeMarks => ({
  isCancelRequested: false,
  pause: { mode: InterruptMode.AfterStep, reason },
});

describe("#1601: the in-memory cluster erases a tree's cached pause reason, for good", () => {
  it("drops the reason it cached and keeps every other mark; the tree's row and another tree's reason stay", async () => {
    const cluster = new InMemoryCluster(() => new Date(0));
    const coordinator = cluster.coordinatorOf("i-1");
    await coordinator.publishMarks(TREE, { ...pausedTo(REASON), fencedThroughToken: 3 });
    await coordinator.publishMarks(OTHER, pausedTo("another's reason"));

    await coordinator.markErased(TREE);

    expect(cluster.pushedMarksOf(TREE)).toStrictEqual({
      isCancelRequested: false,
      pause: { mode: InterruptMode.AfterStep },
      fencedThroughToken: 3,
    });
    expect(cluster.pushedMarksOf(OTHER)).toStrictEqual(pausedTo("another's reason"));
    expect(cluster.keptRows()).toStrictEqual([
      { ...TREE, counter: 0, pause: { mode: InterruptMode.AfterStep } },
      {
        ...OTHER,
        counter: 0,
        pause: { mode: InterruptMode.AfterStep, reason: "another's reason" },
      },
    ]);
  });

  it("a push after the erasure keeps its marks and never the reason; a push to another tree keeps its reason", async () => {
    const cluster = new InMemoryCluster(() => new Date(0));
    const coordinator = cluster.coordinatorOf("i-1");
    await coordinator.markErased(TREE);

    await coordinator.publishMarks(TREE, { ...pausedTo(REASON), isCancelRequested: true });
    await coordinator.publishMarks(OTHER, pausedTo(REASON));

    expect(cluster.pushedMarksOf(TREE)).toStrictEqual({
      isCancelRequested: true,
      pause: { mode: InterruptMode.AfterStep },
    });
    expect(cluster.pushedMarksOf(OTHER)).toStrictEqual(pausedTo(REASON));
    expect(cluster.pushesOf(TREE)).toBe(1);
  });

  it("a push with no pause after the erasure is kept as it is", async () => {
    const cluster = new InMemoryCluster(() => new Date(0));
    const coordinator = cluster.coordinatorOf("i-1");
    await coordinator.markErased(TREE);
    const marks: TreeMarks = { isCancelRequested: true, fencedThroughToken: 2 };

    await coordinator.publishMarks(TREE, marks);

    expect(cluster.pushedMarksOf(TREE)).toBe(marks);
    expect(cluster.keptRows()).toStrictEqual([{ ...TREE, counter: 0 }]);
  });

  it("is idempotent: a repeat erases again; a tree never pushed is marked erased all the same", async () => {
    const cluster = new InMemoryCluster(() => new Date(0));
    const coordinator = cluster.coordinatorOf("i-1");

    await coordinator.markErased(TREE);
    await coordinator.markErased(TREE);

    expect(cluster.pushedMarksOf(TREE)).toBeUndefined();
    await coordinator.publishMarks(TREE, pausedTo(REASON));
    expect(cluster.pushedMarksOf(TREE)?.pause).toStrictEqual({ mode: InterruptMode.AfterStep });
  });

  it("#1604: drops the hold it cached with the reason, and a later push keeps no hold either — another tree's hold stays", async () => {
    const cluster = new InMemoryCluster(() => new Date(0));
    const coordinator = cluster.coordinatorOf("i-1");
    const hold = { reason: HoldReason.NoCompatibleBuild, heldAt: 5, liftAt: null, holdEpoch: 2 };
    await coordinator.publishMarks(TREE, { ...pausedTo(REASON), hold, fencedThroughToken: 4 });
    await coordinator.publishMarks(OTHER, { isCancelRequested: false, hold });

    await coordinator.markErased(TREE);

    expect(cluster.pushedMarksOf(TREE)).toStrictEqual({
      isCancelRequested: false,
      pause: { mode: InterruptMode.AfterStep },
      fencedThroughToken: 4,
    });
    expect(cluster.pushedMarksOf(OTHER)).toStrictEqual({ isCancelRequested: false, hold });
    await coordinator.publishMarks(TREE, { isCancelRequested: true, hold });
    expect(cluster.pushedMarksOf(TREE)).toStrictEqual({ isCancelRequested: true });
  });

  it("rejects while the cluster is down, erasing nothing", async () => {
    const cluster = new InMemoryCluster(() => new Date(0));
    const coordinator = cluster.coordinatorOf("i-1");
    await coordinator.publishMarks(TREE, pausedTo(REASON));
    cluster.isDown = true;

    // the double throws as its other calls do; the wrapper's await turns it into its rejection
    expect(() => coordinator.markErased(TREE)).toThrow("the cluster is down");

    cluster.isDown = false;
    expect(cluster.pushedMarksOf(TREE)).toStrictEqual(pausedTo(REASON));
  });
});

describe("#1601: ClusterExecutionLeaseRepository.markErased — the database first, then the cluster, fail closed", () => {
  it("clears the reason in both: the database's row and the cluster's cache, and answers the database's true", async () => {
    const cluster = new InMemoryCluster(() => new Date(0));
    const database = databaseOf();
    const leases = new ClusterExecutionLeaseRepository(cluster.coordinatorOf("i-1"), database);
    await leases.requestPause(TREE, { mode: InterruptMode.AfterStep, reason: REASON });
    expect(cluster.pushedMarksOf(TREE)?.pause?.reason).toBe(REASON);

    expect(await leases.markErased(KEYS)).toBe(true);

    expect((await database.pauseOf(TREE)).pause?.reason).toBeUndefined();
    expect(cluster.pushedMarksOf(TREE)?.pause).toStrictEqual({ mode: InterruptMode.AfterStep });
  });

  it("calls the cluster only after the database answered, with the tree alone", async () => {
    const cluster = new InMemoryCluster(() => new Date(0));
    const database = databaseOf();
    const calls: string[] = [];
    const real = cluster.coordinatorOf("i-1");
    const coordinator: ClusterLeaseCoordinator = Object.assign(Object.create(real) as object, {
      markErased: (tree: ExecutionTree) => {
        calls.push(`cluster ${JSON.stringify(tree)}`);
        return real.markErased(tree);
      },
    }) as ClusterLeaseCoordinator;
    const markErased = database.markErased.bind(database);
    vi.spyOn(database, "markErased").mockImplementation(async (tree) => {
      const answer = await markErased(tree);
      calls.push("database");
      return answer;
    });

    await new ClusterExecutionLeaseRepository(coordinator, database).markErased(KEYS);

    expect(calls).toStrictEqual([
      "database",
      `cluster ${JSON.stringify({ tenantId: "t-a", rootExecutionId: "root-1" })}`,
    ]);
  });

  it("a database that fails rejects the call and the cluster is not erased", async () => {
    const cluster = new InMemoryCluster(() => new Date(0));
    const database = databaseOf();
    const leases = new ClusterExecutionLeaseRepository(cluster.coordinatorOf("i-1"), database);
    await leases.requestPause(TREE, { mode: InterruptMode.AfterStep, reason: REASON });
    vi.spyOn(database, "markErased").mockRejectedValue(new Error("the database is down"));

    await expect(leases.markErased(KEYS)).rejects.toThrow("the database is down");

    expect(cluster.pushedMarksOf(TREE)?.pause?.reason).toBe(REASON);
  });

  it("a cluster down at the erasure rejects it after the database's mark; the retry gets false from the database and still erases the cluster", async () => {
    const cluster = new InMemoryCluster(() => new Date(0));
    const database = databaseOf();
    const leases = new ClusterExecutionLeaseRepository(cluster.coordinatorOf("i-1"), database);
    await leases.requestPause(TREE, { mode: InterruptMode.AfterStep, reason: REASON });
    cluster.isDown = true;

    await expect(leases.markErased(KEYS)).rejects.toThrow("the cluster is down");
    cluster.isDown = false;
    expect(cluster.pushedMarksOf(TREE)?.pause?.reason).toBe(REASON);

    expect(await leases.markErased(KEYS)).toBe(false);
    expect(cluster.pushedMarksOf(TREE)?.pause).toStrictEqual({ mode: InterruptMode.AfterStep });
  });

  it("a pause's push read before the erasure and landing after it leaves no reason in the cluster", async () => {
    const cluster = new InMemoryCluster(() => new Date(0));
    const database = databaseOf();
    const real = cluster.coordinatorOf("i-1");
    let land: (() => void) | undefined;
    const held: ClusterLeaseCoordinator = Object.assign(Object.create(real) as object, {
      publishMarks: async (tree: ExecutionTree, marks: TreeMarks) => {
        await new Promise<void>((resolve) => {
          land = resolve;
        });
        return real.publishMarks(tree, marks);
      },
    }) as ClusterLeaseCoordinator;
    const pausing = new ClusterExecutionLeaseRepository(held, database).requestPause(TREE, {
      mode: InterruptMode.AfterStep,
      reason: REASON,
    });
    await vi.waitFor(() => {
      expect(land).toBeDefined();
    });

    await new ClusterExecutionLeaseRepository(real, database).markErased(KEYS);
    land?.();
    await pausing;

    expect(cluster.pushesOf(TREE)).toBe(1);
    expect(cluster.pushedMarksOf(TREE)?.pause).toStrictEqual({ mode: InterruptMode.AfterStep });
  });
});
