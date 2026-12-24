/**
 * #1661 AC4: the lease row of a tree that ended is removed once the tree is past its horizon, by the adaptive sweep; never a
 * tree that is erased (`erased_at`: the GDPR tombstone), held, live or not ended, and never one whose rows moved while the sweep
 * looked. The fence row (owner and thread keys) and the execution ids STAY: they are what an erasure finds a tree's data by
 * (the coordinator's finding: removing them is an erasure bypass while checkpoints, memory, history, A2A records or files
 * still hold the data). Run on the in-memory store and on SQLite.
 */
import { collect } from "../../src/testing/contracts/execution-lease-fence-gc.cases.js";
import { describe, expect, it } from "vitest";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLease,
} from "../../src/infrastructure/execution-lease.repository.js";
import type { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease-contract.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import {
  ClusterLeaseSyncOutcome,
  type ClusterLeaseSync,
} from "../../src/infrastructure/cluster-lease-types.js";
import {
  endedTreesExpiry,
  ENDED_TREES_PER_ASK,
  MIN_TREE_METADATA_HORIZON,
  treeMetadataHorizonOf,
} from "../../src/infrastructure/ended-tree-gc.js";
import {
  SATURATED_LOOKS_BEFORE_WARNING,
  budgetOf,
  drained,
  noteLook,
} from "../../src/infrastructure/retention-drain.js";
import { removeExpired, type RetentionSources } from "../../src/infrastructure/retention-sweep.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { days, minutes, ms, seconds, type Milliseconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

interface World {
  readonly clock: VirtualClock;
  readonly leases: ExecutionLeaseRepository;
  /** How many execution ids the store keeps for the tree. */
  readonly idsOf: (rootExecutionId: string) => number;
  readonly hasFence: (rootExecutionId: string) => boolean;
  readonly hasLease: (rootExecutionId: string) => boolean;
  /** When the stored lease row of the tree expires (ms). */
  readonly expiryOf: (rootExecutionId: string) => number;
  /** A released lease row put back by hand (#1689: what a store that forgot the tree's end would hold). */
  readonly putLease: (rootExecutionId: string) => void;
  /** The cluster's take of the tree's lease mirrored into the row (#1596). */
  readonly sync: (lease: ExecutionLease) => Promise<ClusterLeaseSync>;
  /** The tree's fence row removed by hand (#1689: what another sweep's removal leaves). */
  readonly dropFence: (rootExecutionId: string) => Promise<void>;
  /** Whether a sweep's mark is on the tree's id row. */
  readonly isMarked: (rootExecutionId: string) => boolean;
}

const application = (clock: VirtualClock) =>
  applicationContextOf({
    ...{ name: "ended-tree-gc-application", version: "1.0.0", instanceId: "instance-1" },
    ...{ startedAt: clock.now(), profiles: ["test"] },
  });

function inMemoryWorld(): World {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const leases = new InMemoryExecutionLeaseRepository(
    storeClockOf(clock),
    application(clock),
    database,
  );
  const key = (root: string) => `default\u0000${root}`;
  return {
    clock,
    leases,
    idsOf: (root) => (database.executionIds.has(root) ? 1 : 0),
    hasFence: (root) => database.treeFences.has(key(root)),
    hasLease: (root) => database.executionLeases.has(key(root)),
    expiryOf: (root) =>
      database.executionLeases.get(key(root))?.lease.expiresAt.getTime() ?? Number.NaN,
    putLease: (root) => {
      const lease = { ...tree(root), holderInstanceId: "elsewhere", token: 9 };
      database.executionLeases.set(key(root), {
        lease: { ...lease, expiresAt: new Date(0), remaining: ms(0) },
        released: true,
      });
    },
    sync: (lease) => leases.syncClusterLease(lease),
    dropFence: (root) => {
      database.treeFences.delete(key(root));
      return Promise.resolve();
    },
    isMarked: (root) => database.treeEnds.get(key(root))?.collectedBy !== undefined,
  };
}

function sqliteWorld(): World {
  const clock = new VirtualClock();
  const connection = connectionTo(temporarySqlitePath());
  const leases = new SqliteExecutionLeaseRepository(
    connection,
    storeClockOf(clock),
    application(clock),
  );
  const count = (sql: string, root: string): number =>
    (connection.database.prepare(sql).get(root) as { n: number }).n;
  return {
    clock,
    leases,
    idsOf: (root) =>
      count("SELECT COUNT(*) AS n FROM execution_ids WHERE root_execution_id = ?", root),
    hasFence: (root) =>
      count("SELECT COUNT(*) AS n FROM agboss_tree_fences WHERE root_execution_id = ?", root) > 0,
    hasLease: (root) =>
      count("SELECT COUNT(*) AS n FROM execution_leases WHERE root_execution_id = ?", root) > 0,
    expiryOf: (root) =>
      count("SELECT expires_at AS n FROM execution_leases WHERE root_execution_id = ?", root),
    putLease: (root) => {
      connection.database
        .prepare(
          `INSERT INTO execution_leases (tenant_id, root_execution_id, holder_instance_id, lease_epoch, expires_at,
           released, yielded) VALUES ('default', ?, 'elsewhere', 9, 0, 1, 0)`,
        )
        .run(root);
    },
    sync: (lease) => leases.syncClusterLease(lease),
    // as another instance's sweep would: through the connection's gate
    dropFence: (root) =>
      connection.serve(() => {
        connection.database
          .prepare("DELETE FROM agboss_tree_fences WHERE root_execution_id = ?")
          .run(root);
      }),
    isMarked: (root) =>
      count(
        "SELECT COUNT(*) AS n FROM execution_ids WHERE execution_id = ? AND fence_collected IS NOT NULL",
        root,
      ) > 0,
  };
}

const tree = (rootExecutionId: string) => ({ tenantId: "default", rootExecutionId });

/** An ended tree: its id claimed, a fence row written (a cancel mark), its lease taken and released. */
async function endedTree(
  world: World,
  root: string,
  mark = true,
  keys = { ownerId: `owner-of-${root}`, threadId: `thread-of-${root}` },
): Promise<ExecutionLease> {
  const identity = { tenantId: "default", executionId: root, rootExecutionId: root, ...keys };
  expect(await world.leases.claimExecutionId(identity)).toBe(true);
  if (mark) await world.leases.requestCancel(tree(root));
  const lease = await world.leases.acquire("default", root, seconds(30));
  if (lease === undefined) throw new Error("the lease is taken");
  await world.leases.release(lease);
  return lease;
}

const everyEnded = () => Promise.resolve(true);

describe.each([
  ["in memory", inMemoryWorld],
  ["on SQLite", sqliteWorld],
])("#1661 AC4: deleteEndedTreeMetadataBefore %s", (_store, worldOf) => {
  it("AC4: removes the lease row of an ended tree past the cutoff, and tells the tree; its fence row and ids stay", async () => {
    const world = worldOf();
    await endedTree(world, "root-1");
    await world.clock.advance(minutes(10));

    const gone = await world.leases.deleteEndedTreeMetadataBefore(
      new Date(world.clock.now().getTime() - minutes(5)),
      10,
      everyEnded,
    );

    expect(gone).toEqual([tree("root-1")]);
    expect(world.hasLease("root-1")).toBe(false);
    expect(world.hasFence("root-1")).toBe(true);
    expect(world.idsOf("root-1")).toBe(1);
  });

  it("AC4: after the sweep an erasure by owner, by thread and by tenant still finds the tree whose data a store holds", async () => {
    const world = worldOf();
    await endedTree(world, "root-1");
    await endedTree(world, "root-2");
    await world.clock.advance(days(400));
    await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, everyEnded);
    const found = async (scope: ErasureScope) =>
      (await world.leases.treesOfScope(scope, { limit: 10 })).items.map(
        ({ rootExecutionId }) => rootExecutionId,
      );

    expect(
      await found({ kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-of-root-1" }),
    ).toEqual(["root-1"]);
    expect(
      await found({ kind: ErasureKind.Thread, tenantId: "default", threadId: "thread-of-root-2" }),
    ).toEqual(["root-2"]);
    expect((await found({ kind: ErasureKind.Tenant, tenantId: "default" })).toSorted()).toEqual([
      "root-1",
      "root-2",
    ]);
  });

  it("AC4: keeps a tree released after the cutoff", async () => {
    const world = worldOf();
    await endedTree(world, "root-1");

    const gone = await world.leases.deleteEndedTreeMetadataBefore(
      new Date(world.clock.now().getTime() - minutes(5)),
      10,
      everyEnded,
    );

    expect(gone).toEqual([]);
    expect(world.hasLease("root-1")).toBe(true);
    expect(world.idsOf("root-1")).toBe(1);
  });

  it("AC4: never a live lease, however old its row", async () => {
    const world = worldOf();
    const identity = { tenantId: "default", executionId: "live", rootExecutionId: "live" };
    await world.leases.claimExecutionId(identity);
    await world.leases.acquire("default", "live", days(30));
    await world.clock.advance(days(10));

    const gone = await world.leases.deleteEndedTreeMetadataBefore(
      world.clock.now(),
      10,
      everyEnded,
    );

    expect(gone).toEqual([]);
    expect(world.hasLease("live")).toBe(true);
  });

  it("AC4: never a tree the root's record does not call ended: it is asked, and its rows stay", async () => {
    const world = worldOf();
    await endedTree(world, "paused-root");
    await endedTree(world, "done-root");
    await world.clock.advance(minutes(10));
    const asked: string[] = [];

    const gone = await world.leases.deleteEndedTreeMetadataBefore(
      world.clock.now(),
      10,
      (candidate) => {
        asked.push(candidate.rootExecutionId);
        return Promise.resolve(candidate.rootExecutionId === "done-root");
      },
    );

    expect(gone).toEqual([tree("done-root")]);
    expect(asked.toSorted()).toEqual(["done-root", "paused-root"]);
    expect(world.hasLease("paused-root")).toBe(true);
    expect(world.hasFence("paused-root")).toBe(true);
  });

  it("AC4: never an erased tree: the tombstone (erased_at) of a GDPR erasure stays for good, and so does its lease row", async () => {
    const world = worldOf();
    await endedTree(world, "erased-root");
    await world.leases.markErased({
      ...tree("erased-root"),
      ownerId: undefined,
      threadId: undefined,
    });
    await endedTree(world, "plain-root");
    await world.clock.advance(days(400));

    const gone = await world.leases.deleteEndedTreeMetadataBefore(
      world.clock.now(),
      10,
      everyEnded,
    );

    expect(gone).toEqual([tree("plain-root")]);
    expect(world.hasFence("erased-root")).toBe(true);
    expect(world.hasLease("erased-root")).toBe(true);
    expect(world.idsOf("erased-root")).toBe(1);
    expect(world.hasFence("plain-root")).toBe(true);
  });

  it("AC4: never a held tree", async () => {
    const world = worldOf();
    await endedTree(world, "held-root");
    await world.leases.raiseFrameworkHold(tree("held-root"), {
      reason: HoldReason.CheckpointUnreadable,
    });
    await world.clock.advance(days(1));

    const gone = await world.leases.deleteEndedTreeMetadataBefore(
      world.clock.now(),
      10,
      everyEnded,
    );

    expect(gone).toEqual([]);
    expect(world.hasFence("held-root")).toBe(true);
  });

  it("AC4: a tree taken again while the sweep looked keeps its rows (checked again where they are removed)", async () => {
    const world = worldOf();
    await endedTree(world, "root-1");
    await world.clock.advance(minutes(10));

    const gone = await world.leases.deleteEndedTreeMetadataBefore(
      world.clock.now(),
      10,
      async (candidate) => {
        // between the look and the removal another instance takes the tree over again
        await world.leases.acquire("default", candidate.rootExecutionId, seconds(30));
        return true;
      },
    );

    expect(gone).toEqual([]);
    expect(world.hasLease("root-1")).toBe(true);
  });

  it("AC4: at most `limit` trees, the rest at the next ask", async () => {
    const world = worldOf();
    for (const root of ["a", "b", "c"]) await endedTree(world, root);
    await world.clock.advance(minutes(10));

    const first = await world.leases.deleteEndedTreeMetadataBefore(
      world.clock.now(),
      2,
      everyEnded,
    );
    const second = await world.leases.deleteEndedTreeMetadataBefore(
      world.clock.now(),
      2,
      everyEnded,
    );

    expect([first.length, second.length]).toEqual([2, 1]);
  });

  it("AC4: trees the sweep keeps (live records) never starve the ended ones behind them", async () => {
    const world = worldOf();
    for (let index = 0; index < 150; index += 1)
      await endedTree(world, `kept-${String(index).padStart(3, "0")}`, false);
    for (let index = 0; index < 3; index += 1) await endedTree(world, `zz-${String(index)}`, false);
    await world.clock.advance(minutes(10));
    const isEnded = (candidate: { rootExecutionId: string }) =>
      Promise.resolve(candidate.rootExecutionId.startsWith("zz-"));

    const gone = await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 5, isEnded);

    expect(gone.map(({ rootExecutionId }) => rootExecutionId).toSorted()).toEqual([
      "zz-0",
      "zz-1",
      "zz-2",
    ]);
  });

  it("AC4: a tree whose lease row has no fence row at all is removed like any other (its id claimed with no key)", async () => {
    const world = worldOf();
    await world.leases.claimExecutionId({ tenantId: "default", executionId: "bare" });
    const lease = await world.leases.acquire("default", "bare", seconds(30));
    if (lease === undefined) throw new Error("the lease is taken");
    await world.leases.release(lease);
    await world.clock.advance(minutes(10));

    const gone = await world.leases.deleteEndedTreeMetadataBefore(
      world.clock.now(),
      10,
      everyEnded,
    );

    expect(gone).toEqual([tree("bare")]);
    expect(world.hasLease("bare")).toBe(false);
  });

  it("#1689 review: a take refuses a live lease and a retired one, takes an expired or a released one, and refuses one the sweep removed", async () => {
    const world = worldOf();
    for (const root of ["live", "retired", "expired", "released", "swept"])
      await world.leases.claimExecutionId({ tenantId: "default", executionId: root });
    const take = (root: string) => world.leases.acquire("default", root, seconds(30));
    await take("live");
    const retired = await take("retired");
    if (retired === undefined) throw new Error("the lease is taken");
    await world.leases.retire(retired);
    await take("expired");
    const released = await take("released");
    if (released === undefined) throw new Error("the lease is taken");
    await world.leases.release(released);
    const swept = await take("swept");
    if (swept === undefined) throw new Error("the lease is taken");
    await world.leases.release(swept);
    await world.clock.advance(seconds(10));

    expect(await take("live")).toBeUndefined();
    expect(await take("retired")).toBeUndefined();
    // a released lease is taken at once, within the time it had left
    expect((await take("released"))?.token).toBe(2);
    // #534: at its expiry a lease is over — taken at that very instant
    await world.clock.advance(seconds(20));
    expect((await take("live"))?.token).toBe(2);
    await world.clock.advance(minutes(10));
    expect((await take("expired"))?.token).toBe(2);
    await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, everyEnded);
    expect(world.hasLease("swept")).toBe(false);
    expect(await take("swept")).toBeUndefined();
  });

  it("#1689 re-review: a fence row whose lease row is back (a store that forgot the tree's end) is no candidate", async () => {
    const world = worldOf();
    await endedTree(world, "lease-back");
    await world.clock.advance(minutes(10));
    await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, everyEnded);
    world.putLease("lease-back");

    const gone = await collect(world.leases, world.clock.now(), 10, () => Promise.resolve(false));

    expect(gone).toEqual([]);
    expect(world.hasFence("lease-back")).toBe(true);
  });

  it("#1689 re-review: a tree whose lease row is back is mirrored like every other — only a swept key with no row is refused", async () => {
    const world = worldOf();
    const lease = await endedTree(world, "cluster-back");
    await world.clock.advance(minutes(10));
    await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, everyEnded);
    world.putLease("cluster-back");

    expect(await world.sync({ ...lease, token: 10 })).toEqual({
      outcome: ClusterLeaseSyncOutcome.Synced,
    });
  });

  it("#1689 security review: the row relied on as the thread's other locator, gone while the stores are asked — the row stays", async () => {
    const world = worldOf();
    const keys = { ownerId: "sibling-owner", threadId: "sibling-thread" };
    await endedTree(world, "sib-a", true, keys);
    await endedTree(world, "sib-b", true, keys);
    await world.clock.advance(minutes(10));
    await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, everyEnded);
    const asked: string[] = [];

    const gone = await collect(world.leases, world.clock.now(), 1, async (probed) => {
      asked.push(`${probed.rootExecutionId}:${probed.threadId ?? "-"}`);
      await world.dropFence(probed.rootExecutionId === "sib-a" ? "sib-b" : "sib-a");
      return false;
    });

    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/:-$/u);
    expect(gone).toEqual([]);
    expect(world.hasFence("sib-a") || world.hasFence("sib-b")).toBe(true);
  });

  it("#1689 security review: a candidate that stopped being one while the page was asked about keeps its row, its mark lifted", async () => {
    const world = worldOf();
    await endedTree(world, "turn-1");
    await endedTree(world, "turn-2");
    await world.clock.advance(minutes(10));
    await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, everyEnded);
    const asked: string[] = [];

    const gone = await collect(world.leases, world.clock.now(), 10, async (probed) => {
      asked.push(probed.rootExecutionId);
      const other = probed.rootExecutionId === "turn-1" ? "turn-2" : "turn-1";
      if (asked.length === 1)
        await world.leases.raiseFrameworkHold(tree(other), {
          reason: HoldReason.CheckpointUnreadable,
          heldByBuildId: "build-a",
        });
      return false;
    });

    // the page is asked about as it was marked; the removal reads each row again
    expect(asked).toHaveLength(2);
    expect(gone.map(({ rootExecutionId }) => rootExecutionId)).toEqual([asked[0]]);
    expect(world.isMarked(asked[0] === "turn-1" ? "turn-2" : "turn-1")).toBe(false);
  });

  it("#1689 security review: a store that fails while asked lifts the sweep's mark — the tree's writes are taken again", async () => {
    const world = worldOf();
    await endedTree(world, "probe-fails");
    await world.clock.advance(minutes(10));
    await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, everyEnded);

    await expect(
      collect(world.leases, world.clock.now(), 10, () =>
        Promise.reject(new Error("a store failed")),
      ),
    ).rejects.toThrow("a store failed");

    expect(world.isMarked("probe-fails")).toBe(false);
    expect(world.hasFence("probe-fails")).toBe(true);
  });

  it("#1689 re-review: the cluster's take of a tree whose lease the sweep removed is refused like a retired one", async () => {
    const world = worldOf();
    const lease = await endedTree(world, "cluster-taken");
    await world.clock.advance(minutes(10));
    await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, everyEnded);

    expect(await world.sync({ ...lease, token: lease.token + 1 })).toEqual({
      outcome: ClusterLeaseSyncOutcome.Retired,
    });
    expect(world.hasLease("cluster-taken")).toBe(false);
  });

  it("#1689 review: a lease whose id was claimed in another tenant stays — its tenant never claimed it", async () => {
    const world = worldOf();
    await world.leases.claimExecutionId({ tenantId: "other", executionId: "shared-id" });
    const lease = await world.leases.acquire("default", "shared-id", seconds(30));
    if (lease === undefined) throw new Error("the lease is taken");
    await world.leases.release(lease);
    await world.clock.advance(minutes(10));

    expect(
      await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, everyEnded),
    ).toEqual([]);
    expect(world.hasLease("shared-id")).toBe(true);
  });

  it("#1689 review: a lease of an id never claimed in its tenant stays — nothing would refuse a take of it once gone", async () => {
    const world = worldOf();
    const lease = await world.leases.acquire("default", "unclaimed", seconds(30));
    if (lease === undefined) throw new Error("the lease is taken");
    await world.leases.release(lease);
    await world.clock.advance(minutes(10));

    expect(
      await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, everyEnded),
    ).toEqual([]);
    expect(world.hasLease("unclaimed")).toBe(true);
  });

  it("AC4: only a tree that can go is asked about: never a lease that expired unreleased, a retired one, an erased or a held tree", async () => {
    const world = worldOf();
    await world.leases.acquire("default", "crashed", seconds(30));
    const retired = await world.leases.acquire("default", "retired", seconds(30));
    if (retired === undefined) throw new Error("the lease is taken");
    await world.leases.retire(retired);
    await endedTree(world, "erased");
    await world.leases.markErased({ ...tree("erased"), ownerId: undefined, threadId: undefined });
    await endedTree(world, "held");
    await world.leases.raiseFrameworkHold(tree("held"), {
      reason: HoldReason.CheckpointUnreadable,
    });
    await endedTree(world, "plain");
    await world.clock.advance(days(1));
    const asked: string[] = [];

    const gone = await world.leases.deleteEndedTreeMetadataBefore(
      world.clock.now(),
      10,
      (candidate) => {
        asked.push(candidate.rootExecutionId);
        return Promise.resolve(true);
      },
    );

    expect(asked).toEqual(["plain"]);
    expect(gone).toEqual([tree("plain")]);
    for (const root of ["crashed", "retired", "erased", "held"])
      expect(world.hasLease(root)).toBe(true);
  });

  it("AC4: a lease that expires exactly at the cutoff stays; one millisecond later it goes", async () => {
    const world = worldOf();
    await endedTree(world, "edge");
    await world.clock.advance(days(1));
    const expiry = world.expiryOf("edge");

    const atCutoff = await world.leases.deleteEndedTreeMetadataBefore(
      new Date(expiry),
      10,
      everyEnded,
    );
    const past = await world.leases.deleteEndedTreeMetadataBefore(
      new Date(expiry + 1),
      10,
      everyEnded,
    );

    expect(atCutoff).toEqual([]);
    expect(past).toEqual([tree("edge")]);
  });

  it("AC4: the oldest release goes first when the limit is short of the due trees", async () => {
    const world = worldOf();
    // taken in one order, released in the opposite one: the store's own order is not the release's
    const taken: ExecutionLease[] = [];
    for (const [root, duration] of [
      ["a", seconds(50)],
      ["b", seconds(40)],
      ["c", seconds(30)],
    ] as const) {
      // #1689 review: a claimed id (a lease of an unclaimed one is never swept)
      await world.leases.claimExecutionId({ tenantId: "default", executionId: root });
      const lease = await world.leases.acquire("default", root, duration);
      if (lease === undefined) throw new Error("the lease is taken");
      taken.push(lease);
    }
    for (const lease of taken.toReversed()) {
      await world.leases.release(lease);
      await world.clock.advance(seconds(1));
    }
    await world.clock.advance(minutes(10));

    const gone = await world.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 1, everyEnded);

    expect(gone).toEqual([tree("c")]);
  });

  it("AC4: a limit of none removes none, and asks about none", async () => {
    const world = worldOf();
    await endedTree(world, "root-1");
    await world.clock.advance(minutes(10));
    const asked: string[] = [];

    const gone = await world.leases.deleteEndedTreeMetadataBefore(
      world.clock.now(),
      0,
      (candidate) => {
        asked.push(candidate.rootExecutionId);
        return Promise.resolve(true);
      },
    );

    expect(gone).toEqual([]);
    expect(asked).toEqual([]);
    expect(world.hasLease("root-1")).toBe(true);
  });

  it("AC4: a tree erased or held while the sweep looked keeps its rows", async () => {
    const world = worldOf();
    await endedTree(world, "erased-meanwhile");
    await endedTree(world, "held-meanwhile");
    await world.clock.advance(minutes(10));

    const gone = await world.leases.deleteEndedTreeMetadataBefore(
      world.clock.now(),
      10,
      async (candidate) => {
        if (candidate.rootExecutionId === "erased-meanwhile")
          await world.leases.markErased({ ...candidate, ownerId: undefined, threadId: undefined });
        else
          await world.leases.raiseFrameworkHold(candidate, {
            reason: HoldReason.CheckpointUnreadable,
          });
        return true;
      },
    );

    expect(gone).toEqual([]);
    expect(world.hasLease("erased-meanwhile")).toBe(true);
    expect(world.hasLease("held-meanwhile")).toBe(true);
  });

  it("AC4: the adaptive sweep drains 5,000 ended trees' lease rows in one look, keeping the erased tombstone and every locator", async () => {
    const world = worldOf();
    for (let index = 0; index < 5_000; index += 1) await endedTree(world, `tick-${String(index)}`);
    await endedTree(world, "erased-root");
    await world.leases.markErased({
      ...tree("erased-root"),
      ownerId: undefined,
      threadId: undefined,
    });
    await world.clock.advance(days(1));
    const source: Pick<RetentionSources, "clock" | "endedTrees" | "sweepBudgetPerTick"> = {
      clock: world.clock,
      endedTrees: {
        leases: world.leases,
        isEnded: everyEnded,
        isOwn: everyEnded,
        horizon: MIN_TREE_METADATA_HORIZON,
      },
      sweepBudgetPerTick: seconds(10),
    };

    const swept = await removeExpired(
      asFixture<RetentionSources>({ ...source, pauseRecordRetention: days(1), pauses: noPauses }),
      (text) => {
        throw new Error(text);
      },
    );

    expect(swept.find(({ what }) => what === "the metadata of ended trees")?.removed).toBe(
      5_001 - 1,
    );
    expect(world.hasLease("tick-0")).toBe(false);
    expect(world.hasLease("tick-4999")).toBe(false);
    expect(world.idsOf("tick-17")).toBe(1);
    expect(world.hasFence("tick-17")).toBe(true);
    expect(world.hasFence("erased-root")).toBe(true);
  }, 120_000);
});

const noPauses = {
  setAsideStaleNoticesBefore: () => Promise.resolve([]),
  deleteByResolvedAtBefore: () => Promise.resolve(0),
};

describe("#1661 AC4: the horizon", () => {
  it("AC4: is the longest of the retentions, and never below two leases", () => {
    expect(treeMetadataHorizonOf([])).toBe(MIN_TREE_METADATA_HORIZON);
    expect(treeMetadataHorizonOf([undefined, ms(5)])).toBe(MIN_TREE_METADATA_HORIZON);
    expect(treeMetadataHorizonOf([days(7), undefined, days(1)])).toBe(days(7));
    expect(MIN_TREE_METADATA_HORIZON).toBe(seconds(60));
  });

  it("AC4: a source with no ended-tree stores sweeps nothing", () => {
    const expiry = endedTreesExpiry({});

    expect(expiry.remove).toBeUndefined();
    expect(expiry.retention).toBeUndefined();
  });

  it("AC4: removes the build identity of each tree it removed, once", async () => {
    const forgotten: (readonly { tenantId: string; rootExecutionId: string }[])[] = [];
    const expiry = endedTreesExpiry({
      endedTrees: {
        leases: {
          deleteEndedTreeMetadataBefore: () => Promise.resolve([tree("a"), tree("b")]),
        },
        builds: {
          forgetExecutionBuilds: (trees) => {
            forgotten.push(trees);
            return Promise.resolve(trees.length);
          },
        },
        isEnded: everyEnded,
        isOwn: everyEnded,
        horizon: MIN_TREE_METADATA_HORIZON,
      },
    });

    const removed = await expiry.remove?.(new Date(0));

    expect(removed).toBe(2);
    expect(forgotten).toEqual([[tree("a"), tree("b")]]);
    expect(expiry.batch).toBe(ENDED_TREES_PER_ASK);
  });
});

describe("#1661 AC4: the budget of a look", () => {
  it("AC4: a look that removed no tree asks the build store about none", async () => {
    let asked = 0;
    const expiry = endedTreesExpiry({
      endedTrees: {
        leases: { deleteEndedTreeMetadataBefore: () => Promise.resolve([]) },
        builds: {
          forgetExecutionBuilds: () => {
            asked += 1;
            return Promise.resolve(0);
          },
        },
        isEnded: everyEnded,
        isOwn: everyEnded,
        horizon: MIN_TREE_METADATA_HORIZON,
      },
    });

    expect(await expiry.remove?.(new Date(0))).toBe(0);
    expect(asked).toBe(0);
  });

  const stubs = (
    clock: VirtualClock,
    asks: { count: number },
    log: string[],
  ): RetentionSources => ({
    clock,
    pauseRecordRetention: days(1),
    pauses: noPauses as never,
    sweepBudgetPerTick: ms(100),
    log: { warn: (code: string) => log.push(code) } as never,
    endedTrees: {
      // always a full batch: never caught up
      leases: {
        deleteEndedTreeMetadataBefore: () => {
          asks.count += 1;
          return clock
            .advance(ms(60))
            .then(() =>
              Array.from({ length: ENDED_TREES_PER_ASK }, (_, index) => tree(`t-${String(index)}`)),
            );
        },
      },
      isEnded: everyEnded,
      isOwn: everyEnded,
      horizon: MIN_TREE_METADATA_HORIZON,
    },
  });

  it("AC4: asks again while it gets a full batch, and stops once the budget is spent", async () => {
    const clock = new VirtualClock();
    const asks = { count: 0 };

    const swept = await removeExpired(stubs(clock, asks, []), () => undefined);

    // 60 ms an ask against 100 ms: the second ask ends the look
    expect(asks.count).toBe(2);
    expect(swept.find(({ what }) => what === "the metadata of ended trees")?.removed).toBe(
      2 * ENDED_TREES_PER_ASK,
    );
  });

  it("AC4: logs retention.sweep-budget-saturated after five looks in a row that spent it all, and not before", async () => {
    const clock = new VirtualClock();
    const log: string[] = [];
    const sources = stubs(clock, { count: 0 }, log);

    for (let look = 1; look < SATURATED_LOOKS_BEFORE_WARNING; look += 1)
      await removeExpired(sources, () => undefined);
    expect(log).toEqual([]);
    await removeExpired(sources, () => undefined);

    expect(log).toEqual(["retention.sweep-budget-saturated"]);
  });
});

describe("#1661 AC4: drained, the adaptive drain of one kind of rows", () => {
  const budget = (clock: VirtualClock, spend: Milliseconds) =>
    budgetOf({ clock, sweepBudgetPerTick: spend });

  it("AC4: a source that tells nothing back is asked once, however much budget is left", async () => {
    let asks = 0;

    const done = await drained(
      {
        remove: async () => {
          asks += 1;
          await Promise.resolve();
        },
        batch: 10,
      },
      new Date(0),
      budget(new VirtualClock(), seconds(5)),
    );

    expect(asks).toBe(1);
    expect(done).toEqual({ removed: undefined, isCutShort: false });
  });

  it("AC4: a short batch ends the drain, and it is not cut short even when the budget is spent", async () => {
    const clock = new VirtualClock();
    const spent = budget(clock, ms(10));
    await clock.advance(ms(50));

    const done = await drained({ remove: () => Promise.resolve(3), batch: 10 }, new Date(0), spent);

    expect(done).toEqual({ removed: 3, isCutShort: false });
  });

  it("AC4: a source with no batch size is asked once", async () => {
    let asks = 0;

    const done = await drained(
      { remove: () => Promise.resolve((asks += 1)) },
      new Date(0),
      budget(new VirtualClock(), seconds(5)),
    );

    expect(asks).toBe(1);
    expect(done).toEqual({ removed: 1, isCutShort: false });
  });

  it("AC4: a full batch at the very end of the budget cuts the look short, with what was removed", async () => {
    const clock = new VirtualClock();
    const spent = budget(clock, ms(100));

    const done = await drained(
      {
        remove: async () => {
          await clock.advance(ms(100));
          return 10;
        },
        batch: 10,
      },
      new Date(0),
      spent,
    );

    expect(done).toEqual({ removed: 10, isCutShort: true });
  });

  it("AC4: the event loop is yielded between two asks", async () => {
    const clock = new VirtualClock();
    let turned = false;
    setImmediate(() => {
      turned = true;
    });
    const seen: boolean[] = [];
    let asks = 0;

    await drained(
      {
        remove: () => {
          seen.push(turned);
          asks += 1;
          return Promise.resolve(asks === 1 ? 10 : 0);
        },
        batch: 10,
      },
      new Date(0),
      budget(clock, seconds(5)),
    );

    expect(seen).toEqual([false, true]);
  });
});

describe("#1661 AC4: noteLook", () => {
  const saturated = (sources: Parameters<typeof noteLook>[0], looks: number) => {
    for (let look = 0; look < looks; look += 1) noteLook(sources, true);
  };

  it("AC4: five looks in a row warn once with the budget and the count, and a sweep with no log says nothing", () => {
    const warnings: unknown[][] = [];
    const log = { warn: (...args: unknown[]) => warnings.push(args) } as never;
    const named = { clock: new VirtualClock(), sweepBudgetPerTick: ms(250), log };
    const unnamed = { clock: new VirtualClock(), log };

    saturated(named, SATURATED_LOOKS_BEFORE_WARNING);
    saturated(unnamed, SATURATED_LOOKS_BEFORE_WARNING);
    expect(() => {
      saturated({ clock: new VirtualClock() }, SATURATED_LOOKS_BEFORE_WARNING);
    }).not.toThrow();

    expect(warnings).toHaveLength(2);
    expect(warnings[0]?.[0]).toBe("retention.sweep-budget-saturated");
    expect(warnings[0]?.[1]).toBe(
      "the retention sweep spent its whole budget (250 ms) in 5 looks in a row and is still behind: raise retention.sweepBudgetPerTick or shorten the runs' retention",
    );
    expect(warnings[1]?.[1]).toContain("(2000 ms) in 5 looks");
  });

  it("AC4: a look that caught up starts the count again", () => {
    const warnings: unknown[][] = [];
    const sources = {
      clock: new VirtualClock(),
      log: { warn: (...args: unknown[]) => warnings.push(args) } as never,
    };

    saturated(sources, SATURATED_LOOKS_BEFORE_WARNING - 1);
    noteLook(sources, false);
    saturated(sources, SATURATED_LOOKS_BEFORE_WARNING - 1);

    expect(warnings).toEqual([]);
  });

  it("AC4: looks that never spend the budget never warn", async () => {
    const clock = new VirtualClock();
    const warnings: string[] = [];
    const sources = {
      ...stubsOf(clock),
      log: { warn: (code: string) => warnings.push(code) } as never,
    };

    for (let look = 0; look < SATURATED_LOOKS_BEFORE_WARNING + 2; look += 1)
      await removeExpired(sources, () => undefined);

    expect(warnings).toEqual([]);
  });
});

/** Sources whose only kind of rows removes nothing (a short batch): a look that never reaches its budget. */
const stubsOf = (clock: VirtualClock): RetentionSources => ({
  clock,
  pauseRecordRetention: days(1),
  pauses: noPauses as never,
  sweepBudgetPerTick: ms(100),
  endedTrees: {
    leases: { deleteEndedTreeMetadataBefore: () => Promise.resolve([]) },
    isEnded: everyEnded,
    isOwn: everyEnded,
    horizon: MIN_TREE_METADATA_HORIZON,
  },
});
