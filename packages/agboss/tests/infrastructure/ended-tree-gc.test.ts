/**
 * #1661 AC4: the lease row of a tree that ended is removed once the tree is past its horizon, by the adaptive sweep; never a
 * tree that is erased (`erased_at`: the GDPR tombstone), held, live or not ended, and never one whose rows moved while the sweep
 * looked. The fence row (owner and thread keys) and the execution ids STAY: they are what an erasure finds a tree's data by
 * (the coordinator's finding: removing them is an erasure bypass while checkpoints, memory, history, A2A records or files
 * still hold the data). Run on the in-memory store and on SQLite.
 */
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
  endedTreesExpiry,
  ENDED_TREES_PER_ASK,
  MIN_TREE_METADATA_HORIZON,
  treeMetadataHorizonOf,
} from "../../src/infrastructure/ended-tree-gc.js";
import { SATURATED_LOOKS_BEFORE_WARNING } from "../../src/infrastructure/retention-drain.js";
import { removeExpired, type RetentionSources } from "../../src/infrastructure/retention-sweep.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { days, minutes, ms, seconds, type Milliseconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

interface World {
  readonly clock: VirtualClock;
  readonly leases: ExecutionLeaseRepository;
  /** How many execution ids the store keeps for the tree. */
  readonly idsOf: (rootExecutionId: string) => number;
  readonly hasFence: (rootExecutionId: string) => boolean;
  readonly hasLease: (rootExecutionId: string) => boolean;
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
  };
}

const tree = (rootExecutionId: string) => ({ tenantId: "default", rootExecutionId });

/** An ended tree: its id claimed, a fence row written (a cancel mark), its lease taken and released. */
async function endedTree(world: World, root: string, mark = true): Promise<ExecutionLease> {
  const identity = {
    tenantId: "default",
    executionId: root,
    rootExecutionId: root,
    ownerId: `owner-of-${root}`,
    threadId: `thread-of-${root}`,
  };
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
      endedTrees: { leases: world.leases, isEnded: everyEnded, horizon: MIN_TREE_METADATA_HORIZON },
      sweepBudgetPerTick: seconds(10),
    };

    const swept = await removeExpired(
      { ...source, pauseRecordRetention: days(1), pauses: noPauses } as RetentionSources,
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
  });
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
  const stubs = (clock: VirtualClock, asks: { count: number }, log: string[]): RetentionSources =>
    ({
      clock,
      pauseRecordRetention: days(1),
      pauses: noPauses,
      sweepBudgetPerTick: ms(100),
      log: { warn: (code: string) => log.push(code) },
      endedTrees: {
        // always a full batch: never caught up
        leases: {
          deleteEndedTreeMetadataBefore: () => {
            asks.count += 1;
            return clock
              .advance(ms(60))
              .then(() =>
                Array.from({ length: ENDED_TREES_PER_ASK }, (_, index) =>
                  tree(`t-${String(index)}`),
                ),
              );
          },
        },
        isEnded: everyEnded,
        horizon: MIN_TREE_METADATA_HORIZON as Milliseconds,
      },
    }) as unknown as RetentionSources;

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
