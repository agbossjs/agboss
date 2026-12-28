/**
 * #1689: the pieces of the GC of fence rows on their own — the expiry the sweep runs (its name, its horizon, the store that
 * stops it, the stores' "holds" kept for a horizon), the probe's helpers, the blockers `agboss doctor` shows, and the
 * in-memory record store's thread status history.
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { heldInTurns } from "../../src/infrastructure/turn-store-erase.js";
import { OrderedCheckpointSaver } from "../../src/app/leased-checkpointer.js";
import { fenceGcBlockersOfInstance } from "../../src/application/fence-gc-blockers.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryCheckpointSaver } from "../../src/infrastructure/contracts.js";
import {
  MIN_TREE_METADATA_HORIZON,
  fenceRowsExpiry,
} from "../../src/infrastructure/ended-tree-gc.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import {
  closedInMemoryUnused,
  isInMemoryCollecting,
  isInMemoryMarkedBy,
  liftStaleMarks,
  markInMemoryFenceCollected,
  markedInMemoryLeaseEnded,
  settleInMemoryFenceCollected,
  unmarkInMemoryFenceCollected,
} from "../../src/infrastructure/in-memory-erasure-reach.js";
import { COLLECTED, livingMarks } from "../../src/infrastructure/fence-mark.js";
import { isRowOf } from "../../src/infrastructure/in-memory-tree-probe.js";
import {
  anyHoldsDataOf,
  isTreeDataProbe,
  type HoldsDataOfEach,
  type ProbedTree,
} from "../../src/infrastructure/tree-data-probe.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import { days, ms, seconds, type Milliseconds } from "../../src/units/index.js";

const tree = (rootExecutionId: string, threadId?: string): ProbedTree => ({
  tenantId: "default",
  rootExecutionId,
  executionIds: [],
  ...(threadId === undefined ? {} : { threadId }),
});

/** An expiry over a lease store that asks the stores about `asked` trees each look, and what each ask answered. */
function expiryAsking(
  horizon: Milliseconds,
  asked: readonly ProbedTree[],
  held: (tree: ProbedTree) => boolean,
) {
  const probed: string[] = [];
  const answers: boolean[] = [];
  const leases = {
    deleteEndedTreeMetadataBefore: () => Promise.resolve([]),
    deleteCollectableFencesBefore: async (
      _cutoff: Date,
      _limit: number,
      holds: HoldsDataOfEach,
    ) => {
      answers.push(...(await holds(asked)));
      return [];
    },
  };
  const store = {
    holdsDataOf: (one: ProbedTree) => {
      probed.push(`${one.rootExecutionId}${one.threadId === undefined ? "" : `@${one.threadId}`}`);
      return Promise.resolve(held(one));
    },
  };
  const expiry = fenceRowsExpiry({
    endedTrees: {
      leases,
      isEnded: () => Promise.resolve(true),
      isOwn: () => Promise.resolve(true),
      horizon,
      stores: { store },
    },
  });
  return { expiry, probed, answers };
}

const at = (offset: number): Date => new Date(new Date(TEST_START).getTime() + offset);

describe("#1689: the fence rows' expiry", () => {
  it("is named, keeps the trees' horizon, and never one below the lease plus the clock-skew margin", () => {
    const short = expiryAsking(ms(0), [], () => false).expiry;
    const long = expiryAsking(days(2), [], () => false).expiry;

    expect(short.what).toBe("the fence rows of ended trees");
    expect(short.retention).toBe(MIN_TREE_METADATA_HORIZON);
    expect(long.retention).toBe(days(2));
  });

  it("a store's 'holds' is kept for exactly a horizon — the answer stays 'holds' — and a thread asked is its own question", async () => {
    const { expiry, probed, answers } = expiryAsking(
      seconds(60),
      [tree("held"), tree("held", "t")],
      (one) => one.threadId === undefined,
    );

    await expiry.remove?.(at(0));
    await expiry.remove?.(at(seconds(59)));
    await expiry.remove?.(at(seconds(60)));

    // asked: the tree, then the tree with its thread (no verdict shared); a minute later both again
    expect(probed).toEqual(["held", "held@t", "held@t", "held", "held@t"]);
    expect(answers).toEqual([true, false, true, false, true, false]);
  });

  it("#1689 re-review: at most one ask's page of verdicts is kept — a page's worth is asked once, one more and the oldest is asked again", async () => {
    const heldOf = (count: number) =>
      Array.from({ length: count }, (_, at) => tree(`held-${String(at)}`));
    const page = expiryAsking(seconds(60), heldOf(100), () => true);
    const more = expiryAsking(seconds(60), heldOf(101), () => true);

    for (const look of [page, more]) {
      await look.expiry.remove?.(at(0));
      await look.expiry.remove?.(at(seconds(1)));
    }

    expect(page.probed).toHaveLength(100);
    // 101 verdicts never fit: the oldest was dropped, and it alone is asked again
    expect(more.probed).toHaveLength(102);
    expect(more.probed.at(-1)).toBe("held-0");
  });

  it("a horizon below the lease plus the margin keeps a verdict for the minimum horizon", async () => {
    const { expiry, probed } = expiryAsking(ms(0), [tree("held")], () => true);

    await expiry.remove?.(at(0));
    await expiry.remove?.(at(seconds(30)));

    expect(probed).toEqual(["held"]);
  });

  it("a store without a probe stops the GC even with no log to say it, and the warning names the store and why", async () => {
    let asked = 0;
    const leases = {
      deleteEndedTreeMetadataBefore: () => Promise.resolve([]),
      deleteCollectableFencesBefore: () => {
        asked += 1;
        return Promise.resolve([]);
      },
    };
    const stores = { custom: new Map(), other: new Set() };
    const silent = fenceRowsExpiry({
      endedTrees: {
        leases,
        isEnded: () => Promise.resolve(true),
        isOwn: () => Promise.resolve(true),
        horizon: ms(0),
        stores,
      },
    });

    expect(await silent.remove?.(at(0))).toBe(0);
    expect(asked).toBe(0);
    const warnings: string[] = [];
    const told = fenceRowsExpiry({
      endedTrees: {
        leases,
        isEnded: () => Promise.resolve(true),
        isOwn: () => Promise.resolve(true),
        horizon: ms(0),
        stores,
      },
      log: {
        info: () => undefined,
        error: () => undefined,
        warn: (_code, message) => warnings.push(message),
      },
    });
    await told.remove?.(at(0));
    expect(warnings).toEqual([
      "the fence rows of ended trees are never collected: custom (Map), other (Set) cannot say whether it still holds a tree's data (no holdsDataOf)",
    ]);
  });
});

describe("#1689: the probe's helpers", () => {
  it("only an object with a holdsDataOf function answers the probe", () => {
    for (const store of [null, undefined, "store", 7, {}, { holdsDataOf: true }])
      expect(isTreeDataProbe(store)).toBe(false);
    expect(isTreeDataProbe({ holdsDataOf: () => Promise.resolve(false) })).toBe(true);
  });

  it("any store without the probe holds; stores that all say no hold nothing", async () => {
    const no = { holdsDataOf: () => Promise.resolve(false) };

    expect(await anyHoldsDataOf({ no, other: {} }, tree("t"))).toBe(true);
    expect(await anyHoldsDataOf({ no, again: no }, tree("t"))).toBe(false);
  });

  it("an in-memory row is a tree's only in its tenant", () => {
    expect(isRowOf({ tenantId: "default", rootExecutionId: "t" }, tree("t"))).toBe(true);
    expect(isRowOf({ tenantId: "other", rootExecutionId: "t" }, tree("t"))).toBe(false);
    expect(
      isRowOf(
        { tenantId: "default", executionId: "child" },
        { ...tree("t"), executionIds: ["child"] },
      ),
    ).toBe(true);
    expect(isRowOf({ tenantId: "default" }, tree("t"))).toBe(false);
  });

  it("the in-memory records hold a thread whose only row is its status history", async () => {
    const database = new InMemoryDatabase();
    const records = new InMemoryExecutionRecordRepository(
      new VirtualClock(),
      randomIdGenerator,
      database,
    );
    database.statusTransitions.set("default\u0000history-only", []);
    database.statusTransitions.set("default\u0000another-thread", []);

    expect(await records.holdsDataOf(tree("unrelated", "history-only"))).toBe(true);
    expect(await records.holdsDataOf(tree("unrelated", "another"))).toBe(false);
  });

  it("a Turn store's tables hold a tree by the record map's keys; a store it cannot read holds", async () => {
    const database = new DatabaseSync(":memory:");
    database.exec(`CREATE TABLE terns (tenant_id TEXT, thread_id TEXT, run_id TEXT);
      INSERT INTO terns VALUES ('default', 'thread-1', 'run-1')`);
    const store = { onDatabase: <T>(work: (opened: DatabaseSync) => T): T => work(database) };

    expect(await heldInTurns(store, tree("run-1"))).toBe(true);
    expect(await heldInTurns(store, tree("run-2"))).toBe(false);
    expect(await heldInTurns({}, tree("run-2"))).toBe(true);
  });
});

describe("#1689: the stores that stop the GC, as `agboss doctor` shows them", () => {
  it("names each store an erasure reaches that has no probe, the checkpoint saver read under its wrappers", () => {
    const probing = { holdsDataOf: () => Promise.resolve(false) };
    const stores = {
      records: probing,
      pausedExecutions: probing,
      executionTrees: probing,
      checkpointer: new OrderedCheckpointSaver(new InMemoryCheckpointSaver()),
      meshRequests: probing,
      a2aTasks: probing,
      a2aFiles: new Map(),
      a2aDirectMessages: probing,
      executionHistory: probing,
      childQueue: probing,
      rootQueue: probing,
      experiments: probing,
      reflectionRollups: probing,
      fencedEffects: probing,
      outboundCalls: probing,
      executionStreams: probing,
      schedules: probing,
      auditLog: new Set(),
    };

    expect(fenceGcBlockersOfInstance(stores as never)).toEqual([
      "a2aFiles (Map)",
      "auditLog (Set)",
    ]);
  });
});

describe("#1689 security review: a sweep's mark on the in-memory store", () => {
  const TREE = { tenantId: "default", rootExecutionId: "marked-root" };
  const KEY = `default\u0000marked-root`;
  const markedWith = (hasFence: boolean): InMemoryDatabase => {
    const database = new InMemoryDatabase();
    database.treeEnds.set(KEY, { endedToken: 5 });
    if (hasFence) database.treeFences.set(KEY, {});
    markInMemoryFenceCollected(database, TREE, 1);
    return database;
  };

  it("a tree with no end recorded is marked by no sweep, and lifting a mark from it changes nothing", () => {
    const database = new InMemoryDatabase();

    expect(isInMemoryMarkedBy(database, TREE, 1)).toBe(false);
    unmarkInMemoryFenceCollected(database, TREE, 1);
    expect(database.treeEnds.has(KEY)).toBe(false);
  });

  it("another sweep's mark is never lifted, its row there or not; its own only while the row is there, the last token kept", () => {
    const withRow = markedWith(true);
    unmarkInMemoryFenceCollected(withRow, TREE, 2);
    expect(isInMemoryMarkedBy(withRow, TREE, 1)).toBe(true);
    unmarkInMemoryFenceCollected(withRow, TREE, 1);
    // the lifted mark stays behind as a negative: the next one is greater
    expect(withRow.treeEnds.get(KEY)).toEqual({ endedToken: 5, collectedBy: -1 });
    expect(markInMemoryFenceCollected(withRow, TREE, 1)).toBe(2);

    const rowGone = markedWith(false);
    unmarkInMemoryFenceCollected(rowGone, TREE, 1);
    expect(isInMemoryMarkedBy(rowGone, TREE, 1)).toBe(true);
  });

  it("handles unclaimed leases, settles collected marks, lifts only out-of-window positive marks, and closes only unused ids without leases", () => {
    const unclaimed = new InMemoryDatabase();
    expect(markedInMemoryLeaseEnded(unclaimed, TREE, 1)).toBe(false);
    expect(unclaimed.treeEnds.has(KEY)).toBe(false);

    const settled = markedWith(true);
    settleInMemoryFenceCollected(settled, TREE);
    expect(isInMemoryMarkedBy(settled, TREE, 1)).toBe(false);
    expect(settled.treeEnds.get(KEY)?.collectedBy).toBe(COLLECTED);

    const now = 1_000_000;
    const { from, to } = livingMarks(now);
    const makeMarked = (collectedBy: number) => {
      const db = new InMemoryDatabase();
      db.treeEnds.set(KEY, { endedToken: 5, collectedBy });
      db.treeFences.set(KEY, {});
      return db;
    };
    const atFrom = makeMarked(from);
    liftStaleMarks(atFrom, now);
    expect(atFrom.treeEnds.get(KEY)?.collectedBy).toBe(from);

    const atTo = makeMarked(to);
    liftStaleMarks(atTo, now);
    expect(atTo.treeEnds.get(KEY)?.collectedBy).toBe(to);

    const pastTo = makeMarked(to + 1);
    liftStaleMarks(pastTo, now);
    expect(pastTo.treeEnds.get(KEY)?.collectedBy).toBe(-(to + 1));

    const lifted = makeMarked(-5);
    liftStaleMarks(lifted, now);
    expect(lifted.treeEnds.get(KEY)?.collectedBy).toBe(-5);
    expect(isInMemoryCollecting(lifted, TREE)).toBe(false);

    const withLease = new InMemoryDatabase();
    withLease.executionIds.set("leased", "leased");
    withLease.rootTenants.set("leased", "default");
    withLease.treeFences.set("default\u0000leased", {});
    withLease.executionLeases.set("default\u0000leased", {
      lease: {
        tenantId: "default",
        rootExecutionId: "leased",
        holderInstanceId: "inst-1",
        token: 1,
        expiresAt: new Date(10_000),
        remaining: seconds(10),
      },
      released: false,
      isRetired: false,
    });
    closedInMemoryUnused(withLease, { tenantId: "default", executionId: "leased" }, 50);
    expect(withLease.treeEnds.has("default\u0000leased")).toBe(false);
    expect(withLease.treeFences.get("default\u0000leased")?.leaseEndedAt).toBeUndefined();

    const ended = new InMemoryDatabase();
    ended.executionIds.set("ended", "ended");
    ended.rootTenants.set("ended", "default");
    ended.treeFences.set("default\u0000ended", {});
    ended.treeEnds.set("default\u0000ended", { endedToken: 5 });
    closedInMemoryUnused(ended, { tenantId: "default", executionId: "ended" }, 50);
    expect(ended.treeEnds.get("default\u0000ended")?.endedToken).toBe(5);
    expect(ended.treeFences.get("default\u0000ended")?.leaseEndedAt).toBeUndefined();

    const keyless = new InMemoryDatabase();
    keyless.executionIds.set("keyless", "keyless");
    keyless.rootTenants.set("keyless", "default");
    closedInMemoryUnused(keyless, { tenantId: "default", executionId: "keyless" }, 50);
    expect(keyless.treeFences.has("default\u0000keyless")).toBe(false);
    expect(keyless.treeEnds.get("default\u0000keyless")?.endedToken).toBeDefined();
  });

  it("leaves a COLLECTED (0) mark untouched when lifting stale marks", () => {
    const database = new InMemoryDatabase();
    database.treeEnds.set(KEY, { endedToken: 5, collectedBy: COLLECTED });
    database.treeFences.set(KEY, {});
    liftStaleMarks(database, 1_000_000);
    expect(database.treeEnds.get(KEY)?.collectedBy).toBe(COLLECTED);
  });

  it("does not touch stores when every candidate tree already has a cached held verdict", async () => {
    let probeReads = 0;
    const store = {
      get holdsDataOf() {
        probeReads += 1;
        return () => Promise.resolve(true);
      },
    };
    const leases = {
      deleteEndedTreeMetadataBefore: () => Promise.resolve([]),
      deleteCollectableFencesBefore: async (
        _cutoff: Date,
        _limit: number,
        holds: HoldsDataOfEach,
      ) => {
        await holds([tree("cached")]);
        return [];
      },
    };
    const expiry = fenceRowsExpiry({
      endedTrees: {
        leases,
        isEnded: () => Promise.resolve(true),
        isOwn: () => Promise.resolve(true),
        horizon: seconds(60),
        stores: { store },
      },
    });

    await expiry.remove?.(at(0));
    const readsAfterWarm = probeReads;
    await expiry.remove?.(at(seconds(1)));

    // Only fenceGcBlockersOf(stores) inspects holdsDataOf once on the warm pass;
    // heldTreesOf(stores, [], isOver) is never called when open.length === 0.
    expect(probeReads).toBe(readsAfterWarm + 1);
  });
});
